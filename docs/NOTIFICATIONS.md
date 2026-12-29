# Notifications

Tessera works while you do something else, and calls you when it has to: when
it needs you, when work you started failed, and when you asked to be told.
Everything else waits behind the bell and in one quiet summary a day.

- [What reaches you, and what waits](#what-reaches-you-and-what-waits)
- [The bell](#the-bell)
- [Your choices](#your-choices)
- [Too many alerts](#too-many-alerts)
- [Quiet at night](#quiet-at-night)
- [On an Android phone](#on-an-android-phone)
- [On a computer and in a browser](#on-a-computer-and-in-a-browser)
- [No alert came](#no-alert-came)
- [The rules in detail](#the-rules-in-detail)

## What reaches you, and what waits

| What happens | When |
|---|---|
| **An alert** that can make a sound | Tessera needs your answer or your OK. Work you started failed. A reminder is due. You asked to be told about a result. A security incident is reported |
| **The daily summary**, one message without a sound | Answers that are finished, messages from bots, scheduled tasks, also when one of them fails |
| **Only in the list** behind the bell | Helpers that are done, an answer you watched arrive, everything you muted |

To hear about one result, say so: "Tell me on my phone when the photos are
sorted." Asking for the work alone is not asking for an alert.

## The bell

The bell opens the list of what happened. Questions that wait for you stand on
top under **Needs you**. Every entry has two lines: whose news it is, and what
it wants or says, such as "Asks: …" or "Failed: …". Press it to go to its chat.

- An entry's **…** says when and why it came. There you also find **Mark
  read**, **Mute** and **Clear**. Holding the entry opens the same menu.
- **Unread**, **Mark all read** and **Clear read** are above the list.
- What you answered on one device leaves the list on all of them.

## Your choices

They are under **Settings → Notifications**.

**This device:**

- **Alerts on this device** turns them on or off where you are.
- **Send a test** shows whether they arrive. **This device** shows one at once,
  and **All devices** sends one to each. On a phone, **In a minute** gives you
  time to close the app first.

**All devices**, one choice for everything that is connected:

| Setting | What it does | At first |
|---|---|---|
| **What can alert me?** | **Important things** is the table above. With **Nothing**, no alert comes, not even when Tessera needs you | **Important things** |
| **Quiet at night** | Holds alerts back between two times | Off |
| **Daily summary** | Comes at a time you pick, or every hour. None comes when there is nothing new | 18:00 |
| **Muted** | Lists what you muted, with **Unmute** | Nothing |

**More:**

- **Show message previews** puts the two lines from the list into the alert. It
  is off at first, so an alert only says that there is something new. Private
  chats never show their words.
- **Alert sound** opens the phone's own settings for Tessera.
- **Faster alerts while working** is explained [below](#on-an-android-phone).
- **Alerts on your other devices** switches them from here.
- **Upcoming reminders** shows what is still to come, with **Change** or
  **Cancel**.

## Too many alerts

Press **Mute** in the chat's menu, or behind the entry's **…**. From then on
nothing from that chat, bot or scheduled task rings, on any device. The entries
still arrive in the list.

**Muting covers everything:** its requests for your OK, and a security incident
it reports. Look into the chat yourself while it is muted.

**Unmute** is in the same places. What came in the meantime doesn't ring later.

## Quiet at night

Turn it on and pick two times. They start at 22:00 and 07:00. In between
nothing rings by itself, and no summary comes. In the morning one silent
summary names what was held back.

These still come at night:

- a reminder you set
- what you asked to hear from a scheduled task at an hour you named, such as
  "wake me at 5 if it rains", when the task began within the last hour
- an urgent alert you asked for
- a reported security incident

**A request for your OK doesn't ring at night.** It waits for an hour in the
list and in its chat, as it does by day. Without an answer, that step isn't
done.

## On an Android phone

Tessera uses no push service of Google or anyone else. Your phone asks your own
computer for news.

- **With the app open,** alerts come at once.
- **After you leave the app** it stays connected for up to five minutes while a
  chat works. When none does, Android may cut the connection within seconds, so
  the phone looks for news once more, about a minute after you left. With
  **Faster alerts while working** switched off, it does the same while a chat
  works.
- **With the app closed,** the phone looks for news about every 15 minutes, and
  when a reminder is due. In deep sleep Android can make that much longer.

**So an alert on a sleeping phone can come late, and it is no guarantee.** A
request for your OK waits for an hour, and it can end before the phone looks
again.

Turning **Alerts on this device** off also ends the looking in the background.
An app that you stopped in Android's settings gets nothing until you open it
again.

Android lists two kinds of alerts for Tessera: **Page** can make a sound,
**Digest** never does. Change sound and vibration there.

## On a computer and in a browser

- **The desktop app** shows alerts while it is running.
- **A browser** shows them only after you turned on **Alerts on this device**
  and allowed it, and only while the browser runs with Tessera open in a tab.
  They never say what they are about.
- **While you look at Tessera,** a short message inside it takes the place of
  the system's alert.

The device on which you are looking at a chat doesn't ring for that chat. Your
other devices still get its questions. An answer that ends while you watch it
rings nowhere.

## No alert came

Go through these from the top:

1. **Send a test** → **This device**. If it says "Alerts are off on this
   device.", turn on **Alerts on this device**.
2. "Blocked in this device's settings." means that the system doesn't let
   Tessera show anything. On a phone, press **Open system settings** and allow
   notifications. In a browser, allow them for this site.
3. The test says "Shown on this device.", and you saw nothing? Look at Do Not
   Disturb, and on Android at whether **Page** is switched off.
4. The test works, but the news you expected didn't ring. Look behind the bell:
   the entry's **…** says why, for example because it waited for the summary or
   because you muted it. **What can alert me?** has to be on **Important
   things**.
5. It only fails with the app closed. Press **In a minute** and close the app.
   When it comes late, that is Android saving its battery. Many phones let you
   exempt an app. The name of that setting differs from phone to phone.
6. Nothing comes away from home. The phone has to reach your computer, and the
   computer has to be on. See
   [Away from home](PHONE.md#3-away-from-home).

A test ignores what you muted and the quiet at night. The system's own settings
always win.

## The rules in detail

- **Repeats:** only news with exactly the same words from the same place is put
  together, with a count. Requests for your OK, for passwords, and errors never
  are.
- **A limit for each source:** one chat, bot or scheduled task can ring at most
  12 times an hour with messages and reminders. The rest waits for the summary.
- **Security incidents:** the same source can ring once in four hours. Later
  reports go into the list and the summary. They never disappear.
- **The AI gives the reason.** When it says that you asked for an alert, or
  that something is a security incident, Tessera doesn't check whether that is
  true. You see the reason in the entry's menu, and you can mute the source.
- **The summary** holds nothing you already read, nothing you muted and nothing
  from private chats. When the computer was off at its time, one summary comes
  later, not several.
- **Times** go by the clock of the device on which you last chose them, not by
  the clock of the computer that runs Tessera.
- **A late reminder** says for when it was, for example "Reminder for 8:00 AM".
- **"Arrived"** in a test means that the device took the alert. It doesn't
  prove that it made a sound or that somebody saw it.
