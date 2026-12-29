# Tessera guide

What you can do with Tessera, and how. Each part says first what it is good
for. If Tessera isn't running yet, start with
[Windows](GETTING-STARTED-WINDOWS.md) or
[Linux and macOS](GETTING-STARTED.md), and then add [your phone](PHONE.md).

You can also ask in any chat, for example "How do I get a reminder every
morning?". The AI can look things up in Tessera's own manual.

| I want to | Read |
|---|---|
| ask for something, and see how it is going | [Chats](#chats) |
| decide what it may do without asking me | [What it may do](#what-it-may-do) |
| pick another AI, sign in again, see what it costs | [The AI that answers](#the-ai-that-answers) |
| get the newest version | [Updates](#updates) |
| use it on my phone, tablet or another computer | [Phones and other devices](#phones-and-other-devices) |
| let it use websites, with me watching | [Web views](#web-views) |
| get drawings, pictures, files and videos | [What it shows and gives you](#what-it-shows-and-gives-you) |
| keep texts that both of us work on | [Notes](#notes) |
| be reminded, or have something done every day | [Reminders and scheduled tasks](#reminders-and-scheduled-tasks) |
| give one job to one assistant | [Bots and channels](#bots-and-channels) |
| have several things done at once | [Helpers and many chats at once](#helpers-and-many-chats-at-once) |
| change what it knows about me | [What it remembers](#what-it-remembers) |
| let it work on another computer of mine | [Your other computers](#your-other-computers) |
| talk instead of type | [Voice](#voice) |
| use a command line | [Terminals](#terminals) |
| find a setting | [Settings](#settings) |
| find a key or a command | [Shortcuts and commands](#shortcuts-and-commands) |
| fix something | [When something is wrong](#when-something-is-wrong) |

## Chats

<picture>
  <source media="(prefers-color-scheme: light)" srcset="images/chat-light.png">
  <img src="images/chat-dark.png" alt="Tessera on a computer: the list of chats, a chat at work on its plan, and beside it an answer with a chart">
</picture>

### Start a chat

Good for anything you would ask a helpful person at the next desk: a plan, a
letter, a list to sort, a program that doesn't work. Say what you want, and
what it should look like in the end.

> Plan a three-day bike trip along a river, at most 60 km a day. Put the stops
> in a table and tell me what to book first.

- **A new chat:** press the pencil at the top. The small arrow beside **New
  chat** offers more, and so does holding the pencil on a phone: a private
  chat, a note, a web view, and under **More** a bot, a channel, a scheduled
  task, a terminal or a mosaic.
- **Files and pictures:** press the paper clip, drop them on the chat, or paste
  a picture. Up to 10 at a time, 25 MB each.
- **Point at something:** type `@` and the first letters of a file, a note,
  another chat or a bot.
- **From another app on Android:** press **Share**, then Tessera, then the
  chat. It waits in the message box until you send it.

A chat works in a folder on the computer that runs Tessera. A new installation
makes one for this, called **Tessera**, in your home folder. Look there for
what it made. To work somewhere else, open the chat's menu (**⋯**, on a phone
the chat's name) → **Chat settings** → **Starting folder**.

### What the words beside a chat mean

Every chat says in one line where it stands. You read the same words in the
list, on the tab, at the top of the chat and on your phone. An orange square
means it needs you. A moving sign means it is working, and you may close the
app meanwhile: the work goes on without it.

| You read | What it means | What you do |
|---|---|---|
| a question, such as "Delete 2 folders?", or "Waiting for your answer" | It can't go on without you | Open the chat and answer |
| "Thinking", "Writing a reply", "Editing plan.md", "Running a command", "3 helpers working" | It is working. The time beside it says for how long, and "4 of 7" how far along its plan it is | Nothing |
| "2 commands in the background" | The answer is there, and something it started still runs | Nothing |
| "Waiting for the local model", "Waiting for its turn", "until 3:00 PM" | It waits and goes on by itself | Nothing |
| "Waiting for the training", "looks again at 1:30 PM" | Its answer is there, and it goes on by itself when the work is over or at that time | Nothing |
| "Message waits for the network" | Your message is still on this device | Nothing. It goes out when you are connected |
| "Message not sent" | It didn't go out | Open the chat and send it again |
| "Usage limit reached" | Your plan is used up until the time beside it | Wait, or press **Use another model** |
| "Your Claude sign-in ended", "Your ChatGPT sign-in ended" | The service wants to see you again | Press **Sign in**, see [below](#sign-in-again) |
| "… is busy", "… can't be reached", "… didn't answer" | The AI service has a problem | Press **Try again**, or **Use another model** |
| "Cut off by a restart" | Tessera started again in the middle of the work | Write "go on" |
| "Stopped with an error" | Something else went wrong. The chat says what | Press **Try again** |
| the first words of an answer, or "Done" | A new answer for you | Read it |

A finished piece of work is one line above its answer, such as "Worked for 3m ·
plan.md changed". Press it to see every step: what it read, changed, ran and
looked up. **Settings → Appearance → Work in chats** keeps the steps open, or
hides them.

Work that takes hours, such as a long download, doesn't need you. The chat says
what it waits for, and goes on when that is over. A small line shows where it
did: "Went on by itself after 1h 57m".

### Write while it works

Good for "oh, and one more thing". You don't have to wait for the answer.

- **Just send it.** Your message stands in the chat at once, with "Sent" under
  it. The AI reads it at its next step and goes on with both, and "Sent" turns
  into "Read". Nothing that runs is stopped for it.
- **Read now**, under your message, is there when the AI is in the middle of
  writing. It cuts that short and reads yours first.
- **Later:** the clock button beside Send keeps a message until this answer is
  done. It waits under "After this turn", where you can edit, move, send or
  remove it.
- **While it asks you something**, you can write instead of pressing a button.
  The question closes, and what it asked for isn't done.

### Stop it, or change your mind

- **Stop:** the square beside Send, or Esc twice in the empty message box.
  **Continue** under its last words lets it go on. When helpers or commands
  still run, the square stays, and pressing it again ends them too.
- **Say it differently:** in the menu of your own message (point at it, or hold
  it on a phone) press **Edit**. Nothing changes until you send it.
- **Go back:** type `/rewind`. It shows what can be taken back since your last
  message. Choose **Rewind conversation**, **Restore files**, or both. The chat
  as it was goes to the archive. Only the files the AI edited itself are put
  back. What commands did, changes on other computers and anything already sent
  stay as they are.
- **Try a second way:** **Branch from here** starts a new chat with everything
  up to that message. The first one stays.

### Find, keep and delete chats

- **Search everything**, above the list, finds chats by name and by the words
  in them, and also notes, bots, pictures, files and settings.
- Right-click a chat, or hold it on a phone, for **Rename**, **Pin**, **Mute**,
  **Archive** and **Delete…**. Pinned chats stay at the top, in the order you
  drag them into.
- **Archive** puts a chat out of the way. You find it under **More** →
  **Archived**, where **Restore** brings it back.
- **Delete…** removes a chat and its history for good, on every device.

### Goals and long chats

**A goal** is good for work with a clear end that takes a while. Type `/goal`
and what you want:

> /goal The shop's price list fits on one page and prints in black and white

The AI starts at once, keeps the goal in view however long it takes, and goes
through a list of checks before it says it is done. `/goal` alone shows how far
it is, `/goal clear` ends it.

**A long chat** fills up in time. Older parts then get shortened by themselves,
so you can go on as long as you like, and nothing is deleted. The chat's menu
says how full it is, and **Make room** does it right away.

### Private chats

Good for things that should leave no trace in Tessera. **New** → **Private
chat** is kept only in the server's memory, never on a disk, and only this
device sees it. It can search the web, but it can't open files on the computer
or run commands, and it knows nothing of what Tessera remembers. It is gone
when you close it, sign the device out or Tessera restarts. The service whose
AI answers still gets your messages.

## What it may do

You decide how much Tessera does without asking. New chats start careful.

### Four levels of freedom

| | What it does |
|---|---|
| **Default** | Asks before risky actions, such as deleting folders or sending something out |
| **Ask me** | Also asks before edits and commands |
| **Read-only** | No edits or commands. It reads and answers |
| **YOLO** | Acts without asking. It runs commands, changes and deletes files, and uses the internet and your saved passwords. Only what would wipe the computer stays blocked |

- **For one chat:** its menu → **Permissions**.
- **For new chats:** **Settings → Privacy & safety**. Chats you already have
  keep theirs.
- **Other folders:** the AI asks before it writes outside the chat's folder.
  **What commands can reach**, on the same page, is where you add folders it
  may change, or only read.

**The sandbox.** On Linux, the commands the AI runs are normally fenced in.
They can't see Tessera's own files and saved passwords, and can't become the
computer's administrator.

**Windows has no such fence.** A command you allow there can reach everything
your account can, Tessera's keys and chats included. That is why Default and
YOLO work like Ask me on Windows, and wherever else the sandbox can't be set
up. You can lift this by setting the sandbox to **Off** in **What commands can
reach**. Then nothing stands between a bad command and your files.

### When it asks

<picture>
  <source media="(prefers-color-scheme: light)" srcset="images/phone-approval-light.png">
  <img src="images/phone-approval-dark.png" width="300" alt="A card asks before files are deleted, with the exact command and the buttons Allow once, Deny and Allow in this chat">
</picture>

The card says what it wants in the first line, then shows the exact command or
change, and where it would happen.

| Button | What it does |
|---|---|
| **Allow once** | This one time |
| **Allow … in this chat** | This kind of thing, for the rest of this chat. The button says what it covers |
| **Deny** | Not this. The AI looks for another way or asks you |
| **Details** | More about why it asks |

- If you don't understand the card, write "What does this do?" instead of
  pressing a button. Nothing happens until you allow it.
- A card waits for an hour. Without an answer it isn't done. After fifteen
  minutes it can only be allowed once.
- **Permissions** in the chat's menu lists what you allowed there, under
  **Allowed in this chat**. The X beside it takes it back.

### Passwords and keys

Good for letting it sign in somewhere without showing it your password.

- **When a chat needs one**, a box in the chat says so. Type it there and not
  into your message: the AI never sees it. **Only for this chat** keeps it out
  of your saved ones.
- **Saved ones** are under **Settings → Privacy & safety → Passwords & keys**.
  The AI only knows their names. You can replace a saved value, but nobody can
  look at it again. The first time a chat uses one, it asks you, unless the
  chat is on YOLO.
- **Typed into a message by mistake?** What looks like a key or a login is
  taken out and saved before the AI reads it. This catches the common kinds,
  not everything.

A command that uses a password does get it, and could pass it on. So allow it
only for commands you understand. What protects you, and what doesn't:
[SECURITY.md](SECURITY.md).

## The AI that answers

Tessera has no AI of its own. It uses the ones you connect, and you can change
at any time, also in the middle of a chat.

### Choose a model

A model is one certain AI. Bigger ones are better at hard things, smaller ones
are quicker and cheaper.

- **For this chat:** press the model's name at the top (on a phone, the chat's
  name first). There you also set **Thinking**: more of it helps with hard
  questions and takes longer. **Fast** answers sooner and costs more, where a
  service offers it.
- **For new chats:** **Settings → Models → Model for new chats**.

### Connect another AI

**Settings → Models → Connect** offers:

| | Good when |
|---|---|
| **Sign in with ChatGPT** | You pay for ChatGPT Plus or Pro |
| **Your Claude plan** | You pay for Claude Pro or Max. It runs Claude Code, Anthropic's own program, on the computer Tessera runs on. See [CLAUDE_CODE.md](CLAUDE_CODE.md) |
| **Another API service**, **Anthropic API key** | You have a key and pay for what you use |
| **Local model server** | An AI runs on a computer of yours (llama.cpp, Ollama, LM Studio). Nothing you write leaves your home for it |

### Sign in again

A sign-in can end after a while. The chat that needed it says so and has a
**Sign in** button. Press it and sign in. Your question then goes out again by
itself.

- **ChatGPT** opens OpenAI's page in your browser and comes back by itself. If
  that doesn't work, press **Use a code instead**. When the page doesn't take
  the code, turn on device code login in ChatGPT itself, in its settings under
  Security. With a work account, an administrator does that.
- **Claude:** press **Open sign-in page**, sign in there, copy the code, and
  press **Paste code**. Tessera never sees your Claude password.

### When a limit is reached

Plans allow so much in a few hours or a week. The chat then says when it goes
on. Wait, or press **Use another model**.

If you have several accounts with the same service, **Switch accounts at a
usage limit** in Settings → Models lets a chat go on with the next one. It
starts off, because it can send what is in a chat from a work account to a
personal one, or the other way around.

### What it costs

<picture>
  <source media="(prefers-color-scheme: light)" srcset="images/usage-light.png">
  <img src="images/usage-dark.png" width="560" alt="Settings, Usage: a month of use by model as a chart">
</picture>

**Settings → Usage** counts everything: chats, helpers, titles, scheduled
tasks. Press a column to see that time alone.

- **API prices** shows what the same work would cost when you pay per use.
- **Subscription** shows what your plan costs over the same time, what is left
  of its limits, and what it saved.
- An AI on your own computer is free. A model whose price nobody knows is shown
  without one. These are estimates, not a bill.

Setting a price yourself, and where prices come from:
[Usage and prices](CONFIGURATION.md#usage-and-prices).

## Updates

<picture>
  <source media="(prefers-color-scheme: light)" srcset="images/updates-light.png">
  <img src="images/updates-dark.png" width="560" alt="Settings, Updates: what is new in the next version, and one button">
</picture>

**Settings → Updates** shows whether there is a new version and what is in it.
Press **Update**. Tessera waits for what is running, is away for a moment, and
comes back with your chats and drafts as they were. Your other computers and
the app you pressed it in follow. If the new version doesn't start on Linux or
macOS, the one before comes back by itself. On Windows, open the newest setup
once more by hand.

**Install them at night** does it for you while nothing is running. More, also
for the terminal: [UPDATES.md](UPDATES.md).

## Phones and other devices

<picture>
  <source media="(prefers-color-scheme: light)" srcset="images/pair-light.png">
  <img src="images/pair-dark.png" width="560" alt="Settings, Devices: a code to scan with the phone, and the same as eight digits">
</picture>

Good for asking from the couch, and for saying yes or no while you are out.
All your devices show the same chats, and the work goes on when you close them.

**To add one:** **Settings → Devices → Add… → Connect an app**. Scan the code
with the Tessera app, or type it. A code works once, for ten minutes. If only
the computer itself can reach Tessera so far, press **Let other devices in**
first.

**To remove one:** the same page → the device → **Sign out**. It is cut off at
once. Do this first when a phone is lost.

**A browser instead of the app:** turn on **Open Tessera in a web browser**
under **Settings → Connection**. On another device it needs an address that
begins with https. See [iPhones, and any phone without the
app](PHONE.md#iphones-and-any-phone-without-the-app).

The phone app, use away from home, and iPhones: [PHONE.md](PHONE.md). Alerts:
[NOTIFICATIONS.md](NOTIFICATIONS.md).

## Web views

Good for sites you have to sign in to, for looking things up together, and for
letting the AI fill in a form while you watch.

A web view is a real browser that runs on the computer Tessera is on, shown in
Tessera. Sign in to a site once, and it stays signed in there for all your
devices.

- **Open one:** **New** → **Web view**, then type an address or what to look
  for. Or ask in a chat: "Open the garden center's opening hours."
- **It works in the background.** Each step shows in the chat with a small
  picture, and you can watch.
- **It asks first** before it types a password, sends a form, buys or posts
  something, or downloads a file. It doesn't in a chat on YOLO.
- **Only you can do some things**, such as "I'm not a robot" checks. It then
  hands you the page and waits.
- **Security keys and passkeys** don't work in web views. Pick the site's other
  way to sign in.

A page can contain words that try to give the AI orders. Tessera guards against
that, but nothing guards perfectly, so watch what it does on sites that matter.
More: [WEB_VIEWS.md](WEB_VIEWS.md).

## What it shows and gives you

### Drawings, charts and small tools

<picture>
  <source media="(prefers-color-scheme: light)" srcset="images/visual-light.png">
  <img src="images/visual-dark.png" alt="An answer with a drawing between its paragraphs and a table below">
</picture>

Good for things that words explain badly. Ask for a chart, a drawing of how
something works, a calculator with sliders, or a 3D model you can turn. It
appears in the chat. **Enlarge** makes it bigger, **Ask about this** puts a
question about it into the chat, and **Save** keeps it as a file.

### Files, pictures and videos

Ask for a file, such as "Give me that as a spreadsheet", and it appears in the
chat. **Save** puts it into Downloads on a phone, or where you choose on a
computer. Pictures, recordings and videos open in the chat. The files it works
on open from the chat too, with search inside.

### Whiteboards

A whiteboard is a page the AI keeps up to date in a tile beside the chat: a
seating plan, a score, a form to fill in or sign. Point at something on it and
write "this one", and the AI looks at what you see. Whiteboards have no
connection to the internet and can't reach the rest of the app.

## Notes

Good for what you want to keep: a packing list, a recipe, what the bike shop
said. You and the AI write in the same notes.

- **Write one:** **New** → **Note**, or ask in a chat: "Make a note of this."
  All of them are under **More** → **Notes**.
- Type `/` for headings, lists, tables, pictures and check boxes. Type `[[` to
  link another note.
- When the AI changed a note, **See changes** shows what, and **Undo them**
  takes it back. **Version history** in the note's menu has the earlier ones.
- **Who can read this note?** in its menu → **Hide from agents** keeps it from
  the AI. Only a chat you link it in, and a bot you gave it to, can still read
  it.
- Notes that agents made and nobody opened for 60 days move to the archive. You
  can also download notes as text files (Markdown).

## Reminders and scheduled tasks

Good for what you would forget, and for what bores you. Say it in a chat:

> Remind me every Saturday at 9 to water the tomatoes.
>
> Every weekday at 7, tell me if it will rain on my way to work.

A card shows what it understood. Press **Set it up**, and it is done.

- **A reminder** comes to your phone at that time, word for word. No AI is
  asked, so it costs nothing.
- **An AI task** starts a chat at that time and does the work.
- **A command** runs a program and can tell you when it prints something. See
  [Scheduled commands without an
  AI](CONFIGURATION.md#scheduled-commands-without-an-ai).

All of them are under **More** → **Scheduled**. Each one's menu has **Edit…**,
**Run now**, **Pause future runs** and **Delete…**. They need the computer that
runs Tessera to be on. A run it slept through is made up for when it is back.

## Bots and channels

Good when you want the same kind of help again and again. A bot is an assistant
with a name, a job and a memory of its own, for example one that knows your
garden and one that writes the texts for a small shop.

- **Make one:** **New** → **More** → **Bot**. Pick a start, such as **Writer**
  or **Researcher**, and say what it is for. You can change everything later
  with **Edit bot…**.
- **What it may use:** its own model, tools, saved passwords, notes and level
  of freedom. Give it only what its job needs.
- **Its own work:** a bot can have scheduled tasks, such as a summary every
  Monday.
- **Ask it from another chat** with `@` and its name, or let chats ask bots by
  themselves. **Can chats ask your bots for help?** in Settings → Privacy &
  safety decides about that.

A **channel** (**New** → **More** → **Channel**) is a room with several bots.
Name one with `@` and it answers. The others can read along.

## Helpers and many chats at once

### Helpers

Good for big jobs with parts that don't depend on each other. The AI starts
helpers by itself, for example three that each look at one bike shop. Each
works in a small chat of its own and reports back. You see them in the chat,
can open each one, write to it or stop it.

Helpers use up your plan faster. **Chat settings** → **Helpers** in the chat's
menu switches them off or sets how many may work at once, and for how long. A
new chat allows 4 at once (fewer on a small computer), 40 steps and 15 minutes
each. **Settings → Models → Helpers by default** changes that for new chats.

### Several chats on one screen

Good on a big screen: chats, notes, files and web pages side by side.

- Press a chat in the list and it opens beside those that are open. Where they
  would get too small to read it comes up alone, and the small squares at the
  top lead to the others.
- Drag a chat from the list to the edge of another one, or press Alt+Enter for
  a new one beside this one. Drag a header to move a tile, and double-click it
  to see one tile alone.
- A **mosaic** is a screen of up to nine tiles. Make several, for example one
  for the shop and one for home, and switch with Alt+1 to Alt+9. Your computers
  show the same mosaics. A phone keeps its own row of open chats.

You don't have to watch them all. The list puts chats under **Needs you** when
they wait for you, and Alt+U goes to the next one. The bell keeps what happened
while you were away.

## What it remembers

Good for not having to say things twice. Tell it: "Remember that I'm allergic
to hazelnuts." It also looks through chats from time to time and keeps what
will be useful later, and how it solved something.

**Settings → Memory & skills** shows all of it: what it knows about you, its
notes about your work, and the skills it saved. You can change or remove each
entry. What stands under **Personal** is only for your own chats and the bots
you allow. Private chats see none of it and add nothing.

## Your other computers

Good when your files are on the laptop, or the desktop is much faster than the
computer Tessera runs on. You turn this on at the computer itself, and only
there: in the Tessera app on it, **Settings → Devices → Add… → Let agents use a
computer → Choose access**.

You choose from **Look only**, **Work in folders**, **Full access** and
**Desktop control**. At first it asks before every action. On Windows, commands
run only with the last two, and then reach everything your account can. On macOS
it can work with files but not run commands. **Pause** and **Sign out** are on
every device. Read [MACHINES.md](MACHINES.md) before you choose more than Look
only.

## Voice

Good when your hands are busy.

- **Dictate:** press the microphone in the message box, speak, press it again,
  and check the words before you send. Hold it to send when you let go.
- **Talk with it:** the button that stands where Send is, while the box is
  empty, starts a conversation. **Interrupt** cuts it short, and **End** closes
  it. When something needs your OK, it sends you back to the chat.
- **Where your voice goes:** the setting **Automatic** uses your device or your
  own server, never a service you pay for. **Settings → Web & voice** changes
  that. The first time, the server may need a few minutes to get its voice
  ready.

More, and which languages: [VOICE.md](VOICE.md). A microphone and speaker of
your own: [VOICE_LINK.md](VOICE_LINK.md).

## Terminals

**In the app:** **New** → **More** → **Terminal** opens a command line on the
computer Tessera runs on, for you alone. Agents never get one. It is off until
you turn it on in **What commands can reach**. On Windows it isn't fenced in.

**Tessera in a terminal:** type `tessera`. It is made for working on code: one
chat across the window, in the folder you are in, with the tools for files and
commands. The chats are the same ones as in the apps.

| Key or command | |
|---|---|
| Enter, Shift+Enter | Send, new line |
| Alt+Enter | Send after this answer |
| Esc | Stop |
| Shift+Tab | How long it thinks |
| Ctrl+O | Show every step, or fold them |
| Ctrl+T | Show or hide the thinking |
| Y, A, N | Allow once, allow in this chat, deny |
| `/split`, Alt+← and Alt+→ | A second chat beside this one, and moving between them |
| `/chats`, `/new`, `/close` | Open another chat, start one, close this one |
| `/settings` (F2), `/help` (F1 or `?`) | Permissions, model, colors, and all keys |
| Ctrl+C twice, `/quit` | Leave. The work goes on if the server runs in the background |

Commands for scripts, and running the server by hand:
[CONFIGURATION.md](CONFIGURATION.md).

## Settings

**Search settings**, at the top, finds each of them. Most count for all your
devices.

| Page | What is there |
|---|---|
| **Appearance** | Light or dark, text size, color, how much of its work you see. Only for the device you are on |
| **Notifications** | What may alert you, quiet hours, the daily summary |
| **Models** | The AI for new chats, your accounts and services, helpers |
| **Usage** | What was used, what it costs, your plan's limits |
| **Privacy & safety** | How much new chats may do, **Passwords & keys**, **What commands can reach** |
| **Memory & skills** | What it knows about you, and what it learned |
| **Web & voice** | Search, web views, speech |
| **Devices** | Phones and computers, what agents may do on them, and what they did (**Activity**) |
| **Connection** | Home network, use away from home, use in a web browser |
| **Updates**, **Help & tour** | At the foot of the list |

What is only in the config file, for people who like to tune:
[CONFIGURATION.md](CONFIGURATION.md).

## Shortcuts and commands

### Keys

Alt+/ shows them all in the app. On a Mac, Ctrl is Command and Alt is Option.

| Everywhere | |
|---|---|
| Ctrl+K | Search and commands |
| Ctrl+N | New chat |
| Ctrl+F | Find in this chat, note, file or page |
| Ctrl+B | Show or hide the list |
| Ctrl+, | Settings |
| Alt+U | Next chat that waits for you |

| In a chat | |
|---|---|
| Enter, Shift+Enter | Send, new line |
| Ctrl+Shift+Enter | Send when this answer is done |
| ↑ in the empty box | What you wrote last |
| Esc twice in the empty box | Stop |
| Y, A, N | Allow once, allow in this chat, deny |
| 1 to 9 | Pick that answer |

| Tiles and mosaics | |
|---|---|
| Alt+Enter | New chat beside this one |
| Alt+arrows | Go to the next tile that way |
| Alt+Shift+arrows | Swap tiles |
| Ctrl+Alt+arrows | Make a tile larger or smaller |
| Alt+F | One tile alone, and back |
| Alt+Space | Next layout |
| Alt+W, Ctrl+Shift+T | Close a tile, bring it back (in a browser Alt+Shift+W) |
| Alt+1 to Alt+9 | Go to a mosaic |
| Alt+Shift+1 to 9 | Take this tile there |
| Ctrl+Tab, in a browser Alt+\` | All mosaics |

| In a note, file or terminal | |
|---|---|
| Ctrl+Shift+↑ or ↓ | Move the line |
| Ctrl+Shift+L | Replace a word everywhere |
| Ctrl+Alt+G | Go to a line |
| Ctrl+Shift+F, C, V | Find, copy, paste in a terminal |

### Slash commands

Type `/` in the message box to see them.

| | |
|---|---|
| `/new`, `/private` | A new chat, a private one |
| `/clear` | Start over with an empty chat here |
| `/goal` and what you want | Set a goal. `/goal clear` ends it |
| `/queue` and a message | Send it when this answer is done |
| `/rewind` | Take back what happened since your last message |
| `/branch` | Go on in a copy of this chat |
| `/compact` | Shorten the older part now |
| `/model`, `/thinking`, `/fast` | The AI, how long it thinks, fast mode |
| `/permission`, `/yolo` | How much it may do |
| `/show` and an address | A web page beside the chat |
| `/split`, `/bot`, `/cwd`, `/rename` | A chat beside this one, a chat with a bot, another starting folder, another name |

## When something is wrong

| What you see | What helps |
|---|---|
| "Can't reach your server" | Is the computer that runs Tessera on and awake? Is this device on the same Wi-Fi? Away from home you need [remote access](REMOTE_ACCESS.md). **Retry now** asks again |
| "This device was signed out" | Someone signed it out, or its access ended. Get a new code on another device or on the computer, and press **Pair again** |
| "Nothing can answer here yet." | No AI is connected. Press **Connect an AI** |
| The sign-in ended, or a limit is reached | See [Sign in again](#sign-in-again) and [When a limit is reached](#when-a-limit-is-reached) |
| It asks before every little thing | The chat is on Ask me, or Tessera runs on Windows. See [Four levels of freedom](#four-levels-of-freedom) |
| It went in a wrong direction | Stop it, say what is wrong, or go back with `/rewind`. A bigger model or more **Thinking** helps with hard things |
| It takes very long | The line beside the chat says what it waits for. A smaller model, or less **Thinking**, answers sooner |
| A web view doesn't open | **Settings → Web & voice** says why. The server needs a browser such as Chrome or Chromium |
| No alert on the phone | See [NOTIFICATIONS.md](NOTIFICATIONS.md#no-alert-came) |
| An update didn't work | On Linux and macOS the version before goes on running. On Windows, open the newest setup by hand. See [UPDATES.md](UPDATES.md) |

**Still stuck?** Ask in a chat what the message means. In a terminal on the
computer that runs Tessera, `tessera doctor` shows its settings and folders.
You can report a problem on [GitHub](../../../issues). Leave out names,
addresses and keys. Report a security problem privately, as the [security
policy](../SECURITY.md) says.
