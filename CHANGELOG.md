# Changelog

What changed in each version, and what it means for you. The newest version is
on top. The downloads are on the [releases page](../../releases).

To see your version, open **Settings → Updates**, or type `tessera --version`.

- [0.3.2](#032), December 29, 2026
- [0.3.1](#031), December 27, 2026
- [0.3.0](#030), December 25, 2026
- [0.2.0](#020), December 6, 2026
- [0.1.0](#010), October 26, 2026

## 0.3.2

December 29, 2026

A small version. It repairs what went wrong and changes nothing else. Some of the
repairs are about security, so please take it.

**A press on a chat never takes another one away.** A chat you press in the list
opens beside those that are open. Where they would get too small to read, it comes
up alone, and the others are one press away in the bar at the top. Close it, and
the one before it is back. On a phone it gets a page of its own. In 0.3.0 and
0.3.1 it took the place of the chat you were in, on every tablet and phone and on
most laptops. The same goes for notes, bots, tasks and what the search finds. To
put a chat in the place of the one you are in, choose **Open in selected tile** in
its menu, or press Ctrl+Enter in the search.

**Back closes what was opened last.** With a page an agent showed it could close
the chat beside it. After you dropped a chat on another tile it could close the
neighbour, and a phone brought back every chat you had closed, one by one. After
you changed Android's font or display size with Tessera open, one press on Back
left the app. From a chat you wrote in, Back leads to the one you came from and
closes nothing, and it no longer calls up the keyboard.

**Writing on a tablet.** While its keyboard is open, the chat you write in has all
the height that is left. Before, several chats shared it and none of them could be
read. When the keyboard goes, everything stands as before.

**A chat stays where you were reading** while another one is in front of it, on
another page or in another mosaic. It used to jump to its end. A page an agent
showed keeps what you entered in it meanwhile, and what nobody sees costs nothing.

**What you send stays in view.** On an unfolded phone with its keyboard open, or
in a small tile, the chat could be empty after you sent a message, until its
answer began. Now your message stays, or its last lines do, and the answer begins
under it.

**An answer is followed again from its last line on.** When you scrolled back down
until the last line came into view, the chat looked as if it was at its end. But
it stood still while the answer went on below, on a phone nearly every time. Now
it goes along again. A short way up still stops it at once.

**A press on a card counts**, also when a new line in the chat moves the card away
at that very moment.

**A picture in the message box opens by a click**, right up to its X. A click just
beside the X used to remove it. A picture on a message that still waits opens too,
and after a look you go on writing where you were.

**Search finds what is there, the first time too.** On a slow disk, right after a
start, the first search for a very common word could say "No results" although
there were many. Now it says that only when it is true. When the connection breaks
off while you search, the search is done once more by itself. One damaged message
no longer spoils the search for all the others.

**With several devices**, a page that an agent has just put up stays in the mosaic
where you opened it.

**Usage** shows the whole year under its last week.

**In a terminal**, Tessera still shows its models when it is connected to a newer
server that knows a kind of service it doesn't know yet.

### Security

**A tap in an agent's page can't allow a command.** On a phone or tablet, a page
that an agent shows in the chat could scroll the chat just while your finger was
on it. **Allow once** on a card below could then come under your finger and take
the tap, if you had scrolled from that card to the page with your finger on the
card. 0.3.0 and 0.3.1 did that. Now a card takes only a press that begins on that
very button.

**What a project's Claude skills start is shown.** Before a project's own Claude
Code setup is used, Tessera shows the commands it starts by itself and asks you. A
skill or a command could keep its own out of that question: by the way the head of
its file was written, by lying more than eight folders deep, or by being one of
more than 2,000. These ways are closed, and where there are too many to look at,
Tessera says so.

**Deleting by way of a linked folder asks.** In a project with a link to a folder
elsewhere, `cd data && rm -rf ../old` deletes the folder beside the one the link
leads to, outside the project. Tessera took it for a folder in the project that
isn't there, and didn't ask. Now it asks and names the real place.

**Paths are judged by where they lead.** On **Default**, an agent asks before it
changes a file outside the chat's folder. If it wrote the path with `..`, or went
through a link that leads out of the folder, you weren't asked and the change was
refused, so there was no way to allow it. On a Mac, a new file could get through
with `..`. Now you are asked, and your yes counts.

**A project's own Claude setup can't end the server.** A hook with a special blank
in its command, right before the name of a data file, made the server stop when a
chat began in that folder, and folders that link back to themselves kept a chat
from starting. 0.3.0 and 0.3.1 did both.

## 0.3.1

December 27, 2026

The same Tessera, faster and lighter everywhere. Nothing new to learn, and
nothing was taken away. Two faults on phones are gone too: if you use the app on
a phone, take this version soon.

### Faster

**Claude answers sooner.** Claude Code gets ready while you write, not only after
you press send. In our test the first word came after 0.6 seconds instead of 1.4.
Nothing is asked and nothing is used up before you send.

**Long chats stay quick.** Scrolling up through thousands of messages takes a
third of the time it took and doesn't jump while you read. Typing in such a chat
keeps up with you.

**An answer that is being written** costs a phone or a computer much less. Only
the new words are drawn now, not the whole paragraph again and again. In our
tests that is 60 percent less work for plain words, 70 on a phone, and a third
less for a table. (A long block of code costs nearly what it did.) So other chats
stay quick meanwhile, and a battery lasts longer.

**The app opens sooner**, above all on a slow phone or a slow line. In our test
with a phone's network the newest message was there after 0.9 seconds instead of
1.7. In a browser the first picture comes after 0.1 seconds instead of 0.9. What
travels is packed: a start needs 261 KB instead of 805.

**An open app fetches only the chats you look at.** With many chats at work it
used to download the words of all of them. With twelve at work that is 0.9
instead of 5.9 MB a second.

**Your other computers answer sooner** over a slow line. A command there needs
half as many trips.

**Search** answers while you type, also with hundreds of thousands of messages.

**The server starts at once**, however many chats it holds. It used to read every
one of them before it answered. In our test with 22,600 chats on a slow disk the
first start took 79 seconds and every later one 44. Now that is 4 seconds, and
less than one from then on.

### Lighter

**Many agents cost the server much less.** One step of an agent takes 40 percent
less work than before. With many long chats at once the difference is far
greater: in our endurance test with twelve of them the agents slowed down to a
sixth of their pace. Now they keep it. And when the work is done, memory goes
back: a quarter of an hour later the server held 54 MB instead of 106.

**Long Claude chats use up a plan more slowly.** Tessera no longer repeats an
agent's plan and your memory with every message. In our test chat of 60 turns
Claude had to read about a quarter less.

**Quiet when nobody looks.** The desktop app on Linux and the phone app take
their news in one go while they are out of sight, instead of all the time. An
open terminal on Windows no longer looks a hundred times a second whether there
is something new.

### Repaired

**A chat that waits for long work says so, and goes on.** While a training or a
download runs for hours, the list, the tab and the chat now say what it waits for
and when it looks again. Where it went on by itself, the chat shows after how
long and why. An agent that says "I'll look again in an hour" is now held to it.
Before, such a chat could simply rest until you wrote. A bot's chat can wait like
this too, and nothing is called finished while its chat still waits.

**Work that Claude sent off on its own is left alone.** When Claude started a
training with `nohup`, it could end ten minutes after the answer, together with
the idle Claude Code. Now it runs on, as in Claude Code's own terminal, until it
is done or you stop the chat's work, and Claude is asked to follow it.

**Long work is no longer cut off after twelve hours.** That was a guard against
a chat that got stuck, but it went by the clock alone. Now only a chat in which
nothing new came for twelve hours is paused. The same goes for helpers, builds
and training runs that Claude leaves running in the background.

**A page you swipe on a phone glides to its place.** It moved for a moment and
then jumped the last third of the way. So did everything else that Tessera moves
by itself, on every device: a window that fills the screen or trades places, a
photo you swipe away, a message that goes in, an alert that leaves.

**Phones: a message that waited for the network** kept the processor at full
speed until it was sent. So did a file being saved, an update and an open
sign-in.

**Phones: alerts that never came.** Whoever had never touched a notification
setting got none once the app was away for a while.

**Chats stay where they are.** Your own message no longer sits too low and jumps
as the answer begins. A chat that fits into its window stands in it whole. A page
with photos keeps its place while they load, and the photo you look at comes
first.

**After a gap in the connection** every list and chat shows what really happened
meanwhile. Stop, Pin, Archive, Rename and Delete pressed without a network say
that they wait. They are done when it is back, if the app is still open.

**What a step says is so.** The output of a stopped command is what it printed. A
long output says how much is left out. Time a card waited for you is no longer
counted as work, also over a restart. A hit in a command's output leads to that
line.

**Undo the changes** leaves alone what you change in a file while the question
is open, and says so.

**A password you replace stays hidden** like the new one. Only a very simple one
doesn't, such as a plain word or a simple number.

**Tessera's own folder on another disk.** If you moved it and left a link in its
place, commands were kept away from the link but not always from the real folder.
Now both are off limits.

**A task or a bot deleted on one device** no longer comes back when you press
Save in a form that was still open on another.

**Usage** opens at once also with years of history, keeps one colour for each
model, and says "Free" only for what runs on your own computers.

**What you wrote stays in a very long chat.** When a chat outgrows its AI, the
agent goes on from a summary that repeats your first and your latest messages
word for word. After a restart of the server the next summary knew only what came
since the one before. Now it looks at the whole chat again. (Chats with Claude
Code make their own summaries and never had this fault.)

**Notes.** "Compare" shows whole lines, first theirs and then yours. An open
"Version history" follows other devices.

**`tessera run`** gave the right answer and then sometimes ended as if it had
crashed.

**A folder's own Claude Code setup** that changes in the middle of a chat waits
for your OK. YOLO chats still don't ask.

**Terminals on an older Windows** could fold long lines at the wrong place until
their window changed its size. That happened on Windows Server 2022, not on
Windows 11.

**Commands beside a busy server.** `tessera sessions`, `doctor`, `run` and
`notify` opened the data themselves when the server took longer than five
seconds to answer, and chats at work were marked as cut off. Now they say that
the server is busy.

**The database.** SQLite is the newest of its line, without a very rare fault
that could damage a database.

### Good to know

- After the update each server looks through its older chats and writes its
  search index anew, once, in the background. With very many chats that takes
  some minutes. Everything works meanwhile.
- The logo at the start stands a little lower and smaller, and no longer jumps.
- On Linux the strip beside a window you make larger has the page's colour
  instead of white.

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
