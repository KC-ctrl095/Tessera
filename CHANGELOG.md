# Changelog

What changed in each version, and what it means for you. The newest version is
on top. The downloads are on the [releases page](../../releases).

To see your version, open **Settings → Updates**, or type `tessera --version`.

- [0.3.0](#030), December 25, 2026
- [0.2.0](#020), December 6, 2026
- [0.1.0](#010), October 26, 2026

## 0.3.0

December 25, 2026

The version that is easier to start, easier to follow and easier to keep up to
date. Coming from 0.2.0 or 0.1.0, install it once more
([how](README.md#install)): your chats, notes and settings stay. After that it
is one press.

### Getting started

**Sign in to ChatGPT or Claude without a terminal.** The first start asks which
AI to use. Press **Sign in**, sign in on OpenAI's or Anthropic's own page, and
the first chat is ready. For Claude, Tessera offers to install Claude Code,
Anthropic's own program, and starts its sign-in. Tessera never sees your
password.

**The same button when a sign-in ends.** Sign-ins run out after a while. The
chat that needed it now says so and has a **Sign in** button. Your question goes
out again by itself.

**One press lets a phone in.** **Settings → Devices → Add… → Connect an app**
shows a code. If other devices can't reach Tessera yet, the page has a button
for that right there: no restart, and no code that can't work. When the phone
arrives, the card says which one it was.

**In the browser, without an app.** On the computer Tessera runs on, type
`tessera pair --browser`. It opens Tessera in your browser and shows the code to
type there. On a Mac, which has no app yet, this is the way in
([how](docs/GETTING-STARTED.md#on-a-mac)).

**A folder of its own.** A new installation works in a folder called `Tessera`
in your home folder, so that a first try doesn't run in the middle of your
files. **Starting folder** in a chat's menu chooses another one.

### Updates

**Updates with one press.** **Settings → Updates** shows the new version, what
is in it, and one button. It updates your server, then your other computers,
then the app you hold. Chats that are working go on afterwards. In a terminal
it is `tessera update`.

**At night, if you like.** **Install them at night** does it while nothing is
running.

**It takes itself back.** If the new version doesn't keep running on Linux or
macOS, the version before comes back by itself and the page says why. On
Windows the setup keeps no version before.

**Only the real thing is installed.** A release is signed, and every computer
checks the signature before it installs anything. How it works:
[docs/UPDATES.md](docs/UPDATES.md).

### Knowing what is going on

**Every chat says in one line where it stands.** What it needs from you, what it
is doing and for how long, how far along its plan it is, or how it ended. You
read the same words in the list, on the tab, at the top of the chat and on the
phone. What needs you stands on top under **Needs you**.

**Look closer when you want to.** While a chat works you see the step that is
running, with its own clock. Press the line to see all steps: what it read,
changed, ran and looked up. **Settings → Appearance → Work in chats** keeps them
open or hides them.

**Write while it works.** You don't have to wait for the answer any more. Your
message is read at the next step, within seconds, and answered while the work
goes on. **Read now** cuts the current writing short, and the clock button keeps
a message until this answer is done.

**Stop, and go on.** Stop ends the answer. When commands or helpers still run,
it stays there, and pressing it again ends them too, all of them. An answer you
stopped has a **Continue** button under its last words.

**Cards you can judge.** When it asks for your OK, the card begins with what
would happen, in plain words, and shows the exact command or change below.
**Allow in this chat** says what it covers. **Permissions** in the chat's menu
lists what you allowed, and the X takes it back.

**A bell worth opening.** Each entry says whose news it is and what it wants.
What was answered leaves the list on every device.

### On phones and tablets

**Swipe between chats**, go back one step with Android's back gesture, and fill
the screen with one chat on a tablet or an unfolded phone.

**Nothing you wrote gets lost.** Half written messages stay with their chat, also
when you close it. A message written without a connection waits on the device
and goes out when you are back.

**Bigger text, bigger targets.** Every page was gone over with large letters and
with a finger: names are cut once instead of twice, and buttons are big enough
to hit.

### Answers

**Drawings and charts.** They open large, keep readable letters at every width,
and can be saved. **Ask about this** puts a question about one into the chat.

**Tables.** Wide ones fade at the edge where they go on. A table file (CSV) opens
as a table you can search and sort.

**Videos and files.** Videos play in the chat with a player that works on a phone
too, and **Save** puts any file where your device keeps its downloads.

**Search finds more.** **Search everything** looks through chats, notes, bots,
pictures, files and settings at once, also when you only remember some of the
words.

### Reminders and scheduled tasks

**Reminders that need no AI.** "Remind me every Saturday at 9 to water the
tomatoes" comes to your phone word for word and costs nothing.

**More ways to say when.** Once on a date, on the last day of a month, every few
hours between two times, only on chosen days. The list under **More →
Scheduled** says when each one comes next and how the last run went.

### Usage

**Your use as a chart you can walk through.** **Settings → Usage** goes from one
day to years. Drag the strip below the chart to any time, press a column to see
that day, and split it by model. **API prices** and **Subscription** show what
it would have cost and what is left of your plan.

### Web views

**"Sign in with …" works.** Sites that open a small window for a sign-in now get
it. It opens on top of the page, hands over and closes, as in any browser.

**The picture goes on.** When one page followed another at the wrong moment, a
web view could stand still on the old picture until you opened it again. That
no longer happens.

**Several at once.** A page that was opened while the browser was still starting,
or while other pages were being opened, said that the browser is closing. Now it
waits for its turn. That helps slow computers most.

### Many agents at once

**Heavy commands take turns.** When several agents build or test at the same
time, Tessera starts as much as the computer can carry and the rest waits its
turn. Nothing is lost, and nobody has to set anything. On our test, a swarm
of agents was done in about 4 minutes instead of 10.

**A restart is only a pause.** Chats go on by themselves after the server
starts again, with their helpers, waiting commands and questions.

**Lighter.** Long chats, long answers and wide tables take a fraction of the work
they took, and the desktop app gives back the memory of chats you closed.

### Windows and macOS

**Claude works there now.** With the setting Tessera comes with, Claude Code
never started on a computer without the Linux sandbox, and after a good sign-in
Tessera still said that you aren't signed in. Now it starts, and asks you before
each command. On Windows, say **Yes** when the setup asks **Let AI work on this
computer?** Every AI that runs programs needs that there
([why](docs/WINDOWS.md#tessera-guard)).

**It remembers there too.** What Tessera learns from your chats by itself had to
be allowed every time on such a computer, and with Claude it was never saved.
Now it is, without a question.

**Terminals on Windows.** When Tessera ran in the background, a terminal you
opened stayed blank or closed at once. Now it works there too.

**Web views on Windows.** Chrome or Edge started and then never answered
Tessera, so no page ever opened. Now they do.

**Saving on Windows.** A virus scanner that looked at a file for a moment could
make a change, a note or a download fail. Now Tessera waits until it is done.

**Speech on Windows.** What you dictated never appeared while you spoke. In an
account whose name has letters like ë or 山, the server neither spoke nor heard
anything, and on Windows 10 a part of its speech was never installed. Now all of
that works. The first press on the microphone in the app no longer brings up a
question about `http://tauri.localhost`, which is the app itself.

**The window on a laptop.** On many laptops a new window reached under the
taskbar, with the message box. Now it opens in the middle of the room there is.

**PCs with an ARM processor**, such as many new laptops. While Tessera was open,
its setup stopped there with "Failed to kill Tessera". Now it closes Tessera and
goes on, and updates from inside the app work as on any other PC.

**Commands on Windows without Git.** There an agent's commands run in Windows
PowerShell. In an account that never used it, each command first searched for 20
seconds. Now everyday commands start at once, and all others a few minutes after
Tessera's first start.

**Tessera for the Mac.** Ready to install for Macs with Apple's and with Intel's
processors: the server, the terminal and the browser
([how](docs/GETTING-STARTED.md)). 0.2.0 couldn't be built there at all.

### Security

We looked for weak spots in several rounds before this version. These are the
main changes. Some of the problems were in 0.2.0 too, so please update.

- **Passwords you type into a message** are taken out and put into **Passwords &
  keys** before anything is saved or an AI reads it. This catches the common
  kinds, not everything.
- **A folder that brings its own Claude Code hooks or add-ons** asks you before
  any of it runs.
- **Cards show all of what a call does**, also for file changes, scheduled tasks
  and add-ons, and take no press that was meant for something else.
- **Commands in the Linux sandbox** can no longer change the files with which
  programs, sign-ins and desktops start by themselves.
- **On Windows**, a command that would wipe a whole drive, Windows itself or your
  home folder is refused in many more spellings. So is a detour to the files in
  which Tessera keeps its keys.
- **A browser's sign-in stays a browser's**, and removing a device ends its codes
  and sign-ins at once.
- **Pages an agent draws** can't open network connections of their own, take the
  keyboard, or press a button behind them.

[docs/SECURITY.md](docs/SECURITY.md) says what is covered and what isn't.

### For people who run it on a server

- The installer runs over an older version, keeps your settings, and takes over
  a server that was started by hand.
- Browsers can connect from elsewhere once you switch on **Settings →
  Connection → Open Tessera in a web browser**. They are end-to-end encrypted
  too, and nothing has to be switched off for it.
- Commands run in groups of their own where the system allows it (cgroups), so
  that one of them can't starve Tessera. Where it doesn't, Tessera uses its own
  list. There is nothing to set up.
- The server's standard voice works on computers with many processor cores,
  where it stopped at every sentence, and speech no longer needs `bzip2` to be
  installed.
- A computer without a time zone of its own, such as a bare container, is on
  UTC, or on what `TZ` says.
- Two Tesseras on one computer stay apart: letting agents use the computer in
  one no longer replaces the background service of the other.

### Good to know

- The Windows setup isn't signed yet. Windows says it doesn't know the publisher:
  choose **More info**, then **Run anyway**.
- On Windows and on the Mac this version was tried automatically, on real
  computers at GitHub, and not yet by people
  ([what was tried on Windows](docs/WINDOWS.md#what-is-tested-and-what-is-not)).
- There is no app for macOS, iPhone or iPad yet. A server on a Mac can't speak
  by itself: your browser or phone does ([more](docs/VOICE.md#on-a-mac)).
- The new sign-ins to ChatGPT and Claude were tried with stand-ins for both
  services, not with every kind of real account. If yours doesn't work, an API
  key does.

Something is wrong? Please [tell us](../../issues).

## 0.2.0

December 6, 2026

**Answers with visuals.** Key numbers, progress and small charts are drawn right
in the answer. A drawing made for your question, such as a diagram or a small
tool, stands between the paragraphs it belongs to. It runs in a closed frame
without a network.

**A live view while the agent works.** You see the agent's own notes as it goes,
with what it is doing now in the last row. The finished work folds into one line
above the answer.

**Two-way voice.** Talk with a chat and hear it answer while it still writes.
Later sentences come about three times faster than before, and the microphone
goes off on every device when you switch voice off.

**Phones.** A slimmer top bar on foldables, and an entry for Android's assistant
button.

**Faster start** with many chats, and **alerts by importance**: what needs you
comes at once, the rest waits for a daily summary.

**Security.** Web views ask before they reach a site in your private network. A
saved key is removed when its service's address changes to another server.
Saved passwords are hidden wherever instructions or memory reach the AI.

**And** Claude Code chats follow the Claude Code of that time, renaming a note
updates the links to it, and many faults are gone.

## 0.1.0

October 26, 2026

The first public version:

- a server that keeps your chats and does the work, on Linux, macOS and Windows;
- desktop apps for Linux and Windows, a terminal and a browser to use it from,
  all end-to-end encrypted;
- your Claude or ChatGPT plan, API keys, or models on your own computers;
- tools for code, files, commands, the web and a shared browser;
- notes, memory, skills, bots, scheduled tasks and helpers;
- a sandbox for commands on Linux, and a vault for passwords the AI never sees.
