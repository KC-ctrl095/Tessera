# Use your Claude plan

Tessera can run chats through **your own Claude Code**. They then use your Claude plan (Pro, Max or Ultra) instead
of a key that is billed by use, and they have Tessera's own tools as well: notes, whiteboards, memory,
notifications, the browser, your other computers, and your saved passwords and keys.

The first part of this page is for everyone who uses Claude in Tessera. The second part, [How it works
inside](#how-it-works-inside), is for those who run a server for others or want to know exactly what happens.

## On this page

**Using it**

- [What Tessera does and doesn't do with your Claude
  account](#what-tessera-does-and-doesnt-do-with-your-claude-account)
- [Set it up](#set-it-up)
- [Usage and limits](#usage-and-limits), and [when your plan reaches its
  limit](#when-your-claude-plan-reaches-its-limit)
- [More than one Claude account](#more-than-one-claude-account), [fast mode](#fast-mode)
- [Approvals](#approvals): what asks you, [files with keys](#files-with-passwords-and-keys), [a folder's own
  setup](#a-folders-own-claude-code-setup)
- [What Claude can use](#what-claude-can-use): Tessera's tools, MCP servers, helpers, bots
- [While it works](#while-it-works): your messages, another model, background work, compacting and rewinding
- [Private chats](#private-chats)
- [Troubleshooting](#troubleshooting)

**[How it works inside](#how-it-works-inside)**

- [How Tessera's tools get to Claude Code](#how-tesseras-tools-get-to-claude-code), and [what it is
  told](#what-claude-code-is-told)
- [How an action is decided](#how-an-action-is-decided)
- [Built-in adapters](#built-in-adapters): every Claude Code tool and the right it needs
- [Tessera's tools next to Claude Code's](#tesseras-tools-next-to-claude-codes)
- [One process across turns](#one-process-across-turns)
- [A message in the middle of a turn](#a-message-in-the-middle-of-a-turn)
- [Background work and helpers](#background-work-and-helpers)
- [The plan, the checks and the context](#the-plan-the-checks-and-the-context)

## What Tessera does and doesn't do with your Claude account

Anthropic lets you sign in to the official, unmodified Claude Code with your own subscription and run it without its
screen (`claude -p`), also from another program. That is all Tessera does.

**Tessera does:**

- start Anthropic's own installer, and Claude Code's own `claude auth login`, when you press the button for it, and
  show you that program's screen as it is
- run the `claude` you installed, unmodified, as you, with documented options
- ask it `claude --version` and `claude auth status`, to tell you whether it is installed and signed in
- give it Tessera's tools and a few lines of context for each chat
- decide about its actions through the documented interface for other programs, never through your settings files

**Tessera doesn't:**

- sign in to Claude, ask for your Claude password, or show a Claude sign-in of its own. You sign in yourself, in
  Claude Code's own sign-in, from the app or a terminal.
- read, copy, store or pass on Claude Code's credentials or tokens, or read or change `~/.claude`, `~/.claude.json`
  or your Claude Code settings
- change the `claude` program, or call Anthropic's API with your account itself
- share your plan with anyone else. Each person who uses Claude in Tessera signs in to their own Claude Code with
  their own subscription.

**Everything a chat on Claude Code does counts against your plan's limits**, exactly as if you used Claude Code
yourself.

## Set it up

In the app, on any of your devices: **Settings → Models → Your Claude plan**, or Claude on the first start.

1. If Claude Code isn't there yet, **Install Claude Code** runs Anthropic's installer on the computer that runs
   Tessera, as the user Tessera runs as.
2. Claude Code's own sign-in follows. **Open sign-in page** opens Anthropic's page on the device in your hand. If
   that page gives you a code, **Paste code** puts it into Claude Code's terminal.
3. Pick a model under **Claude (your subscription)** for your chats, for example `claude-code/sonnet`,
   `claude-code/opus` or `claude-code/haiku`.

That's all. Tessera's tools and context come with every Claude chat, and there is nothing to configure in Claude
Code. On **Windows**, Tessera Guard has to be installed first ([WINDOWS.md](WINDOWS.md)).

**The small terminal you see there** is that program's own. What it says is Anthropic's, and what you type or paste
goes to it. The server starts these two programs and no other, with fixed arguments, for a paired device's own
connection only, one at a time. It works with terminals turned off, isn't a terminal on the server, and ends when
you close it. Tessera keeps nothing of it: not in a file, a log, a chat or an event to another device. Your device
recognizes the address on it, only so that one press opens it. Afterwards Tessera asks `claude auth status`, nothing
else. The installer and the sign-in see the server's proxy settings (`HTTPS_PROXY` …), never its keys.

**By hand**, in a terminal on that computer, as the user Tessera runs as (**Do it by hand** shows the command for
its system): install it as [Anthropic's page](https://code.claude.com/docs/en/setup) says, for example with
`curl -fsSL https://claude.ai/install.sh | bash`, then run `claude auth login`. `tessera login claude` and
`tessera setup models` do both in a terminal. The app also tells you when it can't be done from there: a container
without a terminal device, no `curl`, a home folder Tessera can't write to, a processor Claude Code isn't made for.

**When the sign-in ends one day**, the chat says so with a **Sign in** button. The same panel opens right there, and
your message goes out again by itself.

**Models and thinking.** The list starts with `opus`, `sonnet`, `haiku` and `fable`, the latest of each, and fills
in with the exact models your Claude Code offers after its first turn. The thinking menu sets Claude Code's effort.
**Default** leaves it to your Claude Code settings.

### When `claude` isn't found

Tessera looks on the `PATH`, then where the installers put it: `~/.local/bin` and `~/.claude/local`, on Windows
`%USERPROFILE%\.local\bin` and npm's folder. It asks `claude` about itself only when something needs it (the setup,
Settings, refreshing the model list, the first chat), never at start, and remembers the answer. A background service
often has a shorter `PATH` than your terminal. If `claude` is somewhere else, name it in `config.toml`:

```toml
[[provider]]
id = "claude-code"
kind = "claude_code"
base_url = "/usr/local/bin/claude"   # the claude command to run
```

From a terminal, `tessera add-provider claude-code --kind claude-code` adds the entry too, and
`--url /path/to/claude` names the command.

## Usage and limits

**Settings → Usage** lists Claude chats under **Claude (your subscription)**, with the tokens used and what they
would have cost at API prices, as Claude Code reports it. That is a comparison, not a bill.

- **The plan and its monthly price** follow what Claude Code reports about your account: Pro $20, Max $100, Ultra
  $200 (the older names Max 5x and Max 20x count as Max and Ultra). A price you entered yourself is kept until the
  plan changes. Tessera asks when Usage opens, at most every 10 minutes, and every 15 minutes while you use Claude,
  never on a timer of its own.
- **The limits** are the ones Claude Code last reported with a reply. When a report lists all of the plan's limits,
  one that is missing from it is gone. A report that names one limit changes only that one. A limit whose time is
  over disappears until it is reported again. Which limits a plan has is up to Anthropic ([their page about
  Ultra](https://support.claude.com/en/articles/17728952-what-is-the-ultra-plan)). Tessera doesn't guess them from
  the plan's name, and never sends a Claude chat just to learn them.

When your plan's 5-hour or weekly limit is nearly used up, the chat says so.

### When your Claude plan reaches its limit

The chat says which limit it is and when it resets, in your device's own time. If Claude Code didn't report a reset
time, the chat says that, and Tessera doesn't guess one. If Claude asks for usage credits, the chat says so and
doesn't wait, because a reset doesn't buy credits.

- **A chat you are watching stops.** Send a message later to continue, or choose another model.
- **Work that goes on without you can wait and continue by itself:** scheduled tasks, helpers, work for another bot,
  chats in YOLO, and chats in which you last wrote at least 15 minutes ago. One turn waits at most six hours in all
  and tries again at most three times. **Stop** ends the wait. If the reset is further away or not known, the turn
  ends with the same notice.
- **One notification at most** comes for it, if notifications about work are on, also after a restart or a new
  connection. Another account, another limit or the next reset can notify again.
- **Another account** is tried first, if you [turned that on](#more-than-one-claude-account). Tessera never changes
  to another model by itself.

## More than one Claude account

Many people have more than one plan, for example a personal one and one for work. **Settings → Models → Another
Claude account** asks for a name such as "Work", and you sign in to it right after, the same way as the first one.

- Each account has its own models (in the model menu under its name), its own usage and limits, and its own Claude
  Code conversations. A chat uses the account whose model you pick for it. With several accounts the model's name
  says which one: "Opus · Work". There can be 8 in all.
- Each account has its own folder for Claude Code's configuration, next to Tessera's data and private to you. That
  is Claude Code's own, documented way of keeping accounts side by side. Tessera only names the folder and runs
  `claude` with it. It never reads, writes or passes on anything in it.
- Removing an account in Tessera leaves Claude Code signed in to it in that folder. To sign out as well, run it once
  with the folder, then type `/logout`:

```bash
CLAUDE_CONFIG_DIR='/home/you/.local/share/tessera-claude/claude-code-work' claude
```

**Switch accounts at a usage limit** (Settings → Models, off by default) lets a chat whose plan is used up go on,
with the same model, on your next Claude account that is signed in to a plan and hasn't reached its own limit. It
starts a fresh Claude Code conversation there, which is told what happened so far. **That can send what is in a chat
from a work account to a personal one, or the other way around.** Private chats and channels never switch.

## Fast mode

The lightning bolt works in Claude chats on the models for which your Claude Code offers it. Answers come faster
from the same model, at a higher price per token. **It is paid from your Claude account's usage credits, not from
your plan's limits**, and usage credits have to be turned on for your account at Anthropic. When Claude Code can't
turn it on, the chat says why and runs at the usual speed. Turning it on in the middle of a long chat costs more
than at its start: the whole conversation is read once again at the fast price.

## Approvals

Claude Code's actions follow the same rules and use the same cards as those of Tessera's own agent, on every device.
That includes actions Claude Code would approve by itself.

| The chat's mode | What asks you | Claude Code's own mode |
|---|---|---|
| **Default** | Risky commands and files, and whatever Claude Code itself asks about | `acceptEdits` |
| **Ask me** | Every command and every change, also what Claude Code would approve by itself. Commands that only read ask too. | `default` |
| **Read-only** | Nothing. Changes are refused. | `plan` |
| **YOLO** | Nothing. What Tessera always refuses stays refused. | `acceptEdits` |

- **A refusal ends that one action, not the turn.** Claude goes on with what else it may do and doesn't try the
  refused action again. Only **Stop** ends the turn.
- **Changing the mode counts at once**, also for a card that is waiting: its action is let through, refused, or
  stays on the card. What was already let through can't be taken back.
- **Allow … in this chat** covers what the card names. For a file that is this path, for an ordinary command exactly
  this command in this folder, never the whole tool. It lasts for that chat, also when Claude Code is started again.
- **A card waits for an hour.** Then it counts as no answer, and nothing ran.
- **Refused in every mode:** protected paths, changes in read-only folders and catastrophic commands, also through
  links to other places and in searches that would reach Tessera's own data. So are Claude's account files, without
  being opened.
- **Helpers never have more rights than the chat that started them**, counted at that moment. If those rights can't
  be read just then, the action is refused.

**When a helper waits for you**, whatever model it runs on, its card is in the chat that started it, and that chat
is told at once. The chat may answer the card only where it could do the same thing itself without asking at that
moment. Otherwise only you can approve it, though the chat may decline it. After an hour without an answer the
helper is told plainly that nothing ran.

**These checks are rules, not a sandbox.** Reading a command's text can't prove what a script or program does. On
Linux, Claude Code and everything it starts also run inside Tessera's command sandbox, unless you turned that off:
Tessera's data, settings and secrets are hidden from it, while your `~/.claude`, the chat's folder and the network
work as usual. On Windows and macOS, and on a Linux that doesn't allow the sandbox, it runs without. There every
command it wants to run asks you, also in YOLO chats, until you choose **Off** under **Settings → Privacy & safety →
What commands can reach**. With **Strict** it doesn't start there. More: [SECURITY.md](SECURITY.md#claude-code).

### Files with passwords and keys

**What Claude Code reads with its own tools reaches Claude before Tessera can take anything out.** So Claude uses
Tessera's `read` and `grep`. They ask as usual and take known secrets out before anything goes back. Claude's own
account files stay refused there too.

Should Claude Code's own Read, Grep, Glob, Bash, PowerShell or NotebookEdit be used all the same, Tessera refuses them
on files that usually hold keys: `.env` and `.env.*`, private keys, the login files of package registries, kubeconfig,
the logins of cloud tools, and the other places for keys that Tessera knows. A project's `.npmrc` or `.pypirc` counts
too, without being opened to look. A search through a whole folder with its own Grep is refused as well, because it
can't be relied on to leave such files out.

**This lowers the risk. It doesn't remove it.** Tessera knows the passwords and keys that are saved in it, and what
usually looks like one. Any other in an ordinary file, or in what a script prints, reaches Claude and stays in its
history. Keep passwords out of ordinary project files.

### A folder's own Claude Code setup

Run without its screen, Claude Code starts a folder's own hooks, MCP servers (`.mcp.json`, also from the folders
above), `env`, helper commands, plugins, and skills that run commands. It doesn't ask whether you trust the folder,
as it does in a terminal. So Tessera asks, once for each folder and content, on a card that shows the real commands:
**Use this folder's own Claude Code setup?** It asks again when they or the scripts in its `.claude` folder change.

- Until you say yes, Claude Code runs with your own settings only. It still gets the project's `CLAUDE.md`, but not
  its rules, skills, commands or agents, nor MCP servers you added for that one folder.
- You can change the answer in the chat's **Permissions**, with **This folder's own setup**.
- **YOLO doesn't ask.** Helpers follow their chat's answer. Scheduled tasks and bots never use such a setup unasked.
- A folder you had used with Claude Code before this question existed counts as agreed, with what it held then.

**A yes trusts the project's code as running it yourself would.** What is compared and what isn't:
[SECURITY.md](SECURITY.md#claude-code).

## What Claude can use

In a chat on Claude Code, Claude Code works in its own way, with its own plan, helpers and questions. **For files,
commands, searches and web pages it uses Tessera's tools.** Tessera takes your passwords and keys out of what those
bring back, before Claude sees it. Claude Code's own (Read, Edit, Bash, WebFetch and so on) would pass it on as it is,
so they are off as soon as there is anything to hide, and a server always has a key of its own. Tessera's tools are:

| Tool | What it's for |
|---|---|
| `note` | Your notes in Tessera |
| `whiteboard` | Something visual in the chat, or a question asked through one |
| `browser` | A real browser. Each step shows in the chat, and you can watch it. |
| `memory` | What it keeps across chats about you and the work |
| `task` | The chat's goal and plan |
| `notify` | A notification on your phone or computer, now or later |
| `share_file` | A file from the server as a download in the chat |
| `machines` | Your other computers ([MACHINES.md](MACHINES.md)) |
| `recall`, `skill`, `docs`, `settings` | Earlier chats, saved procedures, Tessera's guides and settings |
| `schedule`, `message_bot` | Scheduled tasks, and work for your bots |
| `agent`, `agents` | Helpers, also [on other models](#helpers-on-other-models) |
| `read`, `write`, `edit`, `grep`, `glob`, `web_fetch` | Files, searches and web pages with Tessera's checks |
| `bash`, `job` | Commands, also with a saved password, and Tessera's background commands |

They show as the same cards as anywhere in Tessera and run exactly as they do for Tessera's own agent: the same
approvals, the same refusals, the same rules for which bot may use which password or computer.

**A saved password** is given only to a command that names it, and saved values are taken out of the results that go
through Tessera. The command itself can still send the value anywhere. The sites listed for a password don't limit
commands.

### Your own MCP servers and claude.ai connectors

Those you set up in Claude Code itself don't start in Tessera's chats: what they answer would go straight to Claude,
before Tessera could take a password or key out of it. **Set the same server up in Tessera**
([CONFIGURATION.md](CONFIGURATION.md#mcp-servers)). Then every model can use it, each call follows the chat's mode, and
what it answers is cleaned first. Your project instructions and hooks from Claude Code stay.

### Helpers on other models

Claude Code's own helpers (**Agent**) run Claude models. Tessera's `agent` tool can hand a task to any model you
connected, a local one too. Ask Claude to use Tessera's helpers on that model to save your Claude plan. **Other
providers bill their own work.** It counts in the chat's usage, under the model that did it.

- **They work in the background.** Their reports arrive in the chat and wake Claude when all are done. Claude can
  also wait for them.
- **Which model:** the one named for the task, else the one of the helper's type, else the server's model for new
  chats, not the Claude chat's. If that would be Claude Code again, Claude has to choose one, so that no second
  Claude starts unnoticed. An unknown model is refused, with the choices.
- **Rights:** the chat's permissions, computers and passwords, never more. Read-only stays read-only. Helpers can't
  start helpers.
- **How many and how long:** the limits in **Settings → Models → Can new chats use helpers?**, or the chat's own.
  Local servers that answer one request at a time get them one after another.
- **Stop** on a helper ends only that one. Stop in the chat ends the answer, and pressed again all of its helpers.
  Deleting the chat removes them.
- **You can write to Tessera's helpers** in chats of their own, on any model. Claude Code's own helpers you can only
  watch and stop, but the chat's Claude can write to them.
- A helper can work in another folder, inside the chat's folder or one you allowed, and in a git worktree of its
  own. That gives no new access and doesn't choose another computer.
- Private chats have no such helpers.

### Bots on Claude

A bot with a Claude model works the same way. What it is and does is its context, and its tool preset limits both
Tessera's tools and Claude Code's own, also for its helpers: a research bot gets no Bash and no Edit. Its scheduled
tasks run as the bot, and in a channel each bot has its own Claude Code conversation.

### Titles, memory and channels without another model

Chat titles, the review of what to remember, and channels need a model for Tessera's own use. If Claude Code is your
only model, they use it too, with Haiku, its smallest one. A title is one short answer without any tools. The memory
review has only Tessera's tools for memory and skills, none of Claude Code's. Neither is kept in Claude Code's
history. To use another model, choose it under **Settings → Models → Titles and summaries** and **Review chats for
memory**.

## While it works

**You can write at any time.** Claude Code gets your message within a second or two, also while a tool runs, and
takes it up at its next step. If it is only thinking, it drops the thought and turns to your message. What it is
writing to you is finished first, unless you press **Read now**. Its own commands and helpers go on in the
background. An open question closes with your message as the answer. An open approval counts as refused: nothing you
didn't allow runs, and Claude asks again for what is left to do. The details: [A message in the middle of a
turn](#a-message-in-the-middle-of-a-turn).

**Its questions** come as cards in the chat, on your phone too. Tap one or several options, or **Something else…**
to write your own answer. Cancel tells it that you'd rather not say.

**Another model.** Pick one while it works, and the chat goes on with it from the next step, once the running tools
have ended. Another Claude model continues the same Claude Code conversation. Any other model gets what the chat
holds: the plan, your latest messages, what the tools did, and pictures. What was left out is said and can be looked
up. Many or very large pictures can still be too much for a model. While something runs in the background, the model
stays until that has ended. A wait for your plan's limit ends at once. When you go back and forth between models,
each is told what the other said.

**Background work.** When Claude leaves something running, such as a helper, a build or a watcher, the chat waits
for it, quietly. Helpers show in the **Helpers** bar, commands as background commands. When the work ends, Claude
goes on by itself, and that is a turn like any other: it asks for approvals as usual, and Stop ends it. **The wait
ends after 12 hours** in which no helper got on and no command did anything, and the chat says so.

**Compacting.** Claude Code shortens its own conversation when it gets full. **Make room** in the chat's options, or
`/compact` as a message, asks it to do so now. If the model can't, pick another Claude model, and that one does it.

**Rewinding** a chat puts back the files Claude Code changed with its Edit, MultiEdit, Write and NotebookEdit tools
since that point, its helpers' changes too. It does **not** undo:

- what its commands changed (the rewind lists them), what happened on another computer, and what an integration did
- files over 16 MB, and files for which no copy could be made. They are listed as skipped.

If a file changed again after Claude's edit, the preview warns that rewinding overwrites those changes.

## Private chats

A private chat keeps nothing on disk. Claude Code runs in an empty folder without saving its conversation, and
Tessera brings the conversation so far along with each turn. It has only the web: no files, no memory, no context of
yours, no MCP servers. It searches with Tessera's web search.

Claude Code also starts without your or a project's `CLAUDE.md`, hooks, plugins, skills, settings files and
automatic memory (its safe mode). Of the variables you let agent programs see (`agent.pass_env`) it gets none that
load code or settings. Your account stays. A Claude Code too old for these switches ends at its start, before
anything of the chat is sent to it.

**Limits, as Anthropic documents them:** rules an organization's administrator set for Claude Code, hooks included,
still apply in safe mode. So this is no promise of privacy against an organization's own settings. The program may
still look at its settings and plugin lists on disk without using them. And what you write goes to Anthropic, as in
any Claude chat.

## Troubleshooting

| What you see | What it means |
|---|---|
| **Install Claude Code** although you have it | The server doesn't find `claude`. [Name it](#when-claude-isnt-found), then press **Check again**. |
| "Your Claude sign-in ended." | Claude Code isn't signed in any more for the user the server runs as. Press **Sign in** next to it, or run `claude auth login` in a terminal as that user. |
| **Update Claude Code** | Tessera needs version 2.1.317 or newer. Since then Claude Code stops an action when Tessera's answer to it fails. Before, the action just ran. The installer brings an older one up to date, and the account stays signed in. One from a system package stays where it is, and Tessera uses the newer one. |
| It uses an API key, billed by use | Claude Code has a key there, for example `apiKeyHelper` in its settings. **Sign in** next to it uses your plan instead. Tessera doesn't hand its own provider keys to Claude Code. |
| Another program answers | A script named `claude`, for example one that points Claude Code at another service, is what Tessera runs. [Name the real one](#when-claude-isnt-found). |
| "Starting Claude Code" | On a very busy computer it can take minutes. The chat waits up to five. Nothing is sent to it before it has accepted Tessera's checks. If it never starts, your message goes along with the next one you send. |
| "too old for Tessera" | Run `claude update` on the server. The chat keeps its conversation. |
| "stopped before finishing its turn (it was killed, signal 9 …)" | The computer probably ran out of memory. What Claude had said stays in the chat. |
| "Claude is busy, trying again (2 of 10)" | Claude's servers don't answer at the moment. If it gives up, the reason follows. |
| "Tessera's own tools … didn't connect" | This turn goes on without notes, memory and the like. The next message tries again. |
| "This chat's folder … doesn't exist" | Choose another folder for the chat. |
| The turn is marked as unfinished | Claude Code was quiet for 15 minutes and then didn't answer Tessera's question whether it is still there. Look at what was done before you go on. A running tool, work in the background and a card that waits for you don't count as quiet. |

A turn that ends with nothing to show says so, too. If another `claude` renews your sign-in at the same moment, the
chat tries again 30 seconds later.

## How it works inside

### How Tessera's tools get to Claude Code

Tessera starts `claude -p` in the chat's folder and talks to it over its input and output, in the documented format
of Anthropic's Agent SDK (`stream-json`). Its own tools go in with
`--mcp-config '{"mcpServers":{"tessera":{"type":"sdk",…}}}'`, the SDK's kind of server that lives in the program
that started Claude Code. So Claude Code sends its calls for Tessera's tools over the same pipe, and Tessera answers
them for that chat only. There is no port, password or token. The connection belongs to that one process and ends
with it.

Further options are `--model`, `--effort`, `--resume`, `--permission-mode`, `--tools`,
`--append-system-prompt-file`, `--setting-sources` and, for fast mode, `--settings`. Private chats add
`--safe-mode`, `--setting-sources ""`, `--disable-slash-commands`, `--no-session-persistence` and
`--strict-mcp-config`, with the variables `CLAUDE_CODE_SAFE_MODE`, `CLAUDE_CODE_DISABLE_CLAUDE_MDS` and
`CLAUDE_CODE_DISABLE_AUTO_MEMORY`. One call to a Tessera tool may take up to 24 hours, so that a question or an
approval can wait for you.

### What Claude Code is told

- **Tessera's context** goes in a file (`--append-system-prompt-file`) that only your account can read and that is
  deleted afterwards: your memory and profile, what a bot is and does, the names of the passwords and keys it may
  use, your own instructions, the list of skills, and a few lines on the tools. Claude Code reads `CLAUDE.md` itself
  and adds its own date and model, so those aren't repeated.
- **A conversation keeps the same context on every turn**, because a changed one makes Claude read the whole
  conversation again at full price. So what is saved to memory in the middle of a chat reaches it when the
  conversation is compacted, or in the next chat. Changing a setting, or a password or key, brings it up to date on
  the next turn.
- **Editing your profile** renews what a chat is told about you, and it is told once to drop what is no longer
  there. The conversation goes on. It starts afresh only when the chat has just lost access to your personal
  entries.
- **Claude Code's automatic memory is off for the processes Tessera starts**, with Anthropic's documented variable
  `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` ([memory guide](https://code.claude.com/docs/en/memory)). Tessera's `memory`
  is the only one there. Your account's files, saved settings and your own sessions in a terminal are not changed.

### How an action is decided

- **A hook for every action** (`PreToolUse`) is registered over the pipe in every chat and helper. Tessera waits
  until Claude Code has accepted it before any of your words go in. Tessera assesses each action with the mode of
  that moment and everything the chat, bot or helper may do, not only with the tools that are loaded.
- **One card for one action.** The hook and Claude Code's own permission request share an answer by the call's ID,
  its exact input and the mode. A tool that goes through Tessera asks only where Tessera runs it.
- **The copy for rewinding** is made in the same step, after the approval and before Claude Code goes on. Your own
  hooks can run at the same time.
- **Tessera's yes doesn't override Claude Code.** A successful check answers with nothing, not with "allow", so its
  own refusals stay. A failed tool stays failed.
- **Which tools exist** is set at each start with `--tools`, from what the chat may do. Write and Edit are separate
  rights. Tools Tessera doesn't know, and work in Claude's cloud (`RemoteTrigger`, `Agent` with
  `isolation: remote`), stay refused. The limits of bots, helper types and helpers that only report are checked
  again when a tool is used.
- **What Claude Code says about a helper can only narrow its rights.** Its own helpers can't start more helpers, and
  its Plan and Explore types stay read-only. A refused call stays refused, also when a later message about it leaves
  out which helper asked.
- **Handing on work** (`agent`, `agents`, `message_bot`, changes to scheduled tasks) needs an approval that came
  through the main chat's hook for exactly this call, tool and input. An open card is not enough. Anything missing,
  changed or unknown is refused.
- **Card answers from before** a change of mode don't release anything.

### Built-in adapters

Every Claude Code tool runs in the unmodified program. For each, Tessera asks for the same right its own tool would
need. The list follows Anthropic's [tools reference](https://code.claude.com/docs/en/tools-reference.md) and [SDK
input reference](https://code.claude.com/docs/en/agent-sdk/typescript.md).

| Claude Code tools | Right in Tessera, and rules |
|---|---|
| Bash, PowerShell, Monitor | `bash`, with the checks for commands, protected paths and passwords. PowerShell also follows the Windows rules for catastrophic commands. Monitor's WebSockets ask outside YOLO. |
| Read, LSP, Skill | `read`. Known file paths are checked. Skill loads instructions. |
| Write | `write` |
| Edit, MultiEdit, NotebookEdit | `edit` |
| Grep, Glob | `grep`, `glob` |
| WebFetch, WebSearch | `web_fetch`, `web_search` |
| Agent, Task | `agent`, only for helpers on this computer |
| Workflow | `agents` and `bash`, because its script can run any program. Asks outside YOLO, refused in Read-only. |
| SendMessage | `agents`. Plain text to a helper this chat started, by its ID, doesn't ask. Every other destination (a name, another session, another computer, everyone), and any use by a helper, is refused before Claude Code runs it. |
| ListAgents | Not offered: it lists your other Claude Code sessions |
| TaskOutput, TaskStop, BashOutput, KillShell | `job` |
| ScheduleWakeup, CronCreate, CronList, CronDelete | `schedule`. Changes ask outside YOLO and are refused in Read-only. Listing only reads. |
| EnterWorktree, ExitWorktree | `write`, in the folder Claude Code is in. Removing with loss of changes asks outside YOLO. |
| PushNotification | `notify` |
| TodoWrite, TaskCreate, TaskUpdate, TaskGet, TaskList | `task`. What they create and change goes into the chat's one plan in Tessera. |
| ReportFindings, SendFeedback, SubagentHandback, EndConversation | `task`. Sending feedback asks outside YOLO and is refused in Read-only. |
| ListMcpResourcesTool, ReadMcpResourceTool, ReadMcpResourceDirTool, RefreshMcpTools, WaitForMcpServers | `read`. Default and Ask me ask. |
| Artifact, SendUserFile, ShareOnboardingGuide | `share_file`, with its checks of the file and an approval. Listing only reads. |
| Projects | `note`. Reading and searching only read, changes ask outside YOLO. |
| ShowOnboardingRolePicker | `skill_manage`. Changes to a profile or instructions ask outside YOLO. |
| ToolSearch, AskUserQuestion, EnterPlanMode, ExitPlanMode | Part of every chat that has tools. Leaving plan mode can't lift Read-only. |

In the chat they show as the same cards as Tessera's own tools: Bash and PowerShell as commands, Read, Write and
Edit as files, Agent as a helper. That changes only how they look. Unknown tools keep their own name and input, and
missing times or output stay missing.

### Tessera's tools next to Claude Code's

Claude Code keeps its own loop, helpers, plan and compacting. Tessera's tools with similar names stand in for its own,
and work differently: `edit` changes lines Claude was shown before, and `web_fetch` is Tessera's reader. Both kinds stay
within the same rights. Tools that a bot's preset or Read-only turns off
are not offered, and a call to one is refused all the same.

- **Loaded from the start** are `bash`, `read`, `edit`, `write`, `grep`, `glob`, `whiteboard`, `memory`, `task` and
  `skill` (Anthropic's `anthropic/alwaysLoad`). Claude Code finds the others by name with its ToolSearch. If tool
  search is off, it may load all of them. Tessera leaves that setting alone.
- **`web_search`** is Tessera's, with the search service you chose or the one Automatic picks. Claude Code's own
  WebSearch is off.
- **`lsp`** is offered when language servers are on and one fits the project.
- **MCP servers configured in Tessera** come through as `mcp__SERVER__TOOL`, with Tessera's approvals.
- **`save_secret`** asks you for a password or login on a card. Claude names only what is needed and why, never a
  value, and you type it into Tessera's own fields. If the value was already written in the chat earlier, **it stays
  in Claude Code's own history, which Tessera never edits**. The chat says so, drops the link to that conversation,
  and the next turn starts from Tessera's cleaned history.
- **Project instructions and skills** come from Tessera's own list. Nothing is copied into Claude's folders.
- **Compaction:** Claude's own summary of a conversation isn't visible to Tessera and is never claimed to be.

### One process across turns

Starting Claude Code takes a few seconds, against under one for one that is already running. So after a turn Tessera
keeps a chat's Claude Code for up to 10 minutes, and your next message goes straight to it. At most three are kept,
and one more waits for a message while you write it. Each needs a few hundred MB. The time is
`claude_keep_open_minutes` under `[agent]` in `config.toml`. 0 starts a new one for every turn, and none ahead.

What Claude let go of on purpose (`nohup train &`) runs on when its process is closed, as in Claude Code's own terminal.
Everything else it started ends with it, and stopping the chat's work ends both. On Windows a closed process still takes
along all it started.

**It starts while you write.** Where none is kept for a chat, one starts with the first letter of your message, the
first word you speak or the first file you add, and is ready when you send. A new chat's does the same, one at a time
for each device. Until you send it is given nothing: no model is asked, and nothing of your plan is used. If you choose
something else before that, it ends and the right one starts. One that gets no message ends five minutes after the last
sign of writing.

**Your own hooks start with it,** those you set up in Claude Code itself. So a `SessionStart` hook runs with the first
letter, also for a message you never send, and once more after another choice. The next one starts only when the one
before has ended, with its `SessionEnd` hook. `claude_keep_open_minutes = 0` turns the early start off.

None starts ahead:

- while a turn of the chat runs, or where Claude Code would go on by itself with work that was stopped,
- where the folder brings a setup of its own that you haven't said yes to, also in YOLO: there your message starts it,
- where nobody is signed in, after a Stop on that computer, or while memory is short (known on Linux only),
- where Tessera can't tell which files Claude Code reads as it starts, for example when a `CLAUDE.md` imports one from
  Claude's own account folder.

Your message goes to one that started ahead only if a new one would be the same: the same settings and folder, the same
day, and no change in the project's `CLAUDE.md`, what it imports, `.claude/rules`, commands, agents, skills or setup. What
Claude Code looks up elsewhere as it starts, such as your own `CLAUDE.md`, the state of git and what a `SessionStart`
hook says, is as old as that first letter.

A new one starts when the chat's model, thinking, permission mode, fast mode, folder, account, sandbox or context
changed, after a rewind, and when it was stopped. Changed settings, tools or integrations reach Claude Code between
turns, never in the middle of one. A password saved on a card doesn't need a new start: its name comes with the next
message.

If a kept one goes on by itself, because work ended that Tessera hadn't seen, that becomes a turn of the chat, with
nothing new sent to it. If the chat's settings have changed since, it is closed, and the chat goes on in a new one
and says so. After a Stop on that computer it doesn't go on at all. What Tessera turns down meanwhile is said in
Tessera's words, never as a Stop.

### A message in the middle of a turn

- **While a tool runs,** your message is written to Claude Code at once and taken up with that tool's result. A
  message held back until the result would be read a whole step later.
- **While it only thinks,** the message goes in with priority after a second and a half. Claude Code drops the
  thought and goes on with the message. Its background work isn't touched.
- **While it writes to you, or writes a call,** that is finished first, unless you press **Read now**. An older
  Claude Code that doesn't know these messages is told between its steps.
- **Its own commands and helpers** go on in the background, as with Ctrl+B in its terminal. The chat's Stop still
  ends a command your message moved there. One that was started in the background on purpose goes on.
- **Tessera's waits end for it:** waiting for a job, a long `bash` or a command on another computer goes on as a
  job.
- **Cards and questions:** a question that is open closes with your message as its answer, and an approval that is
  open as a refusal. Claude is told that what you asked for before still stands. An approval that opens *after* you
  sent the message stays open. What Claude Code's own helpers wait for stays as it is, because the message is for
  the chat's Claude.
- **What holds a message back:** a setting that changes what Claude Code is told or may use. Then it opens the next
  run, right after this turn. While background work runs, only a change of the command sandbox does, and the chat
  says so.
- **The order in the chat** is yours: your message stands between the tool's call and its result. A model that reads
  the chat later gets the result first and your message after it, as Claude Code did.
- **Stop with an unread message** takes the message out of Claude Code's queue, and the next turn starts with it at
  once. If Claude Code takes it up while it closes and says so in time, the next turn continues without sending it
  again. **It can arrive twice** in one case: an older Claude Code accepts it, and its confirmation comes more than
  eight seconds after Stop. If you press Stop again before the turn has ended, nothing starts, and your message
  stays as a card.
- Unread messages are kept with the chat, also through a restart of the server.

### Background work and helpers

- **What counts:** helpers, commands, monitors and scheduled wake-ups that Claude Code reports keep its input open,
  even when a report leaves out that they run in the background. A call whose result is missing keeps it open too,
  but isn't counted as running.
- **When it ends,** Claude Code usually goes on by itself. Tessera waits up to 10 minutes for its first words,
  because a long conversation can take a while.
- **If Claude Code's reports get lost or garbled, the chat may go on waiting** until Stop or the 12 hours. Tessera
  can't tell an end it never saw. After Stop, everything Claude Code started is ended as for any command. Cleanup
  after a crash isn't guaranteed.
- **A new message goes into the same process,** also after a setting changed. Each action is checked against the
  settings of that moment.
- **Its own helpers** show like Tessera's: a card, a row in the Helpers bar with what each does, its steps and time,
  and a chat of its own to read. **Stop** ends one alone, and the turn goes on without it. If that fails, the turn
  isn't ended instead. Claude can write to one again after it ended or Tessera was restarted (`SendMessage`), and it
  goes on in the same chat. A helper for which Claude Code reports no chat shows only the facts it reported, without
  Open or Stop.
- **You can't write to Claude Code's own helpers**, and their changes can't be applied or thrown away separately.
  What they cost isn't reported separately either.
- **Records of each decision** are kept in memory until the turn is over, so that a late or changed repeat of a call
  can't get a fresh approval. In a turn that goes on for very long, through many waits, that memory grows.

### The plan, the checks and the context

- **One plan.** Tessera's `task` holds the goal, the plan, what counts as done and the evidence for it, decisions
  and results. Claude Code's own TaskCreate, TaskUpdate and TodoWrite feed that same plan. Failed calls don't change
  it. What changed is told to Claude outside its fixed context, and after compacting it gets the whole plan again,
  without a turn of its own.
- **Checks before it finishes** work as in other chats ([COMPLETION_CHECKS.md](COMPLETION_CHECKS.md)): changed files
  need a check that covers them, on the computer where they are. At most once per turn Claude is asked to go on
  because something is unchecked or unfinished, however many helpers report. `verify_check` can be `"on"`,
  `"strict"` or `"off"`, and `completion_check` can be off.
- **How full the chat is** comes from Claude Code itself where it can say so (**reported**), else Tessera estimates
  it (**estimated**). What a chat has used in all is never shown as its current size.
- **Moving to a fresh conversation** (another model or account, or one that can't be continued) sends the plan, the
  last summary Tessera has, your latest messages, short notes on what the tools did, and pictures. What was left out
  can be fetched with `recall`.
