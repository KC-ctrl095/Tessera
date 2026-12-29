// The notification center: everything that notified the user in one list (the bell), a tap opens
// its chat; read, unread, clear; scheduled runs and their schedules' ends; who sees what; an older
// server. Desktop, folded phone (344 px) and unfolded phone, dark and light.
import { APP, SHOTS, check, chosen, device, finish, mock, openMore, run, sidebarPick, signIn, sleep, written, wsClient } from "./cdp.mjs";
import { notificationRaces } from "./notification-races.mjs";

const SID = "ses_7d3a91e5c4b2";
const wait = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(80);
  }
  return null;
};
const inbox = (p, js) => p.eval(`__mod('lib/notificationInbox.ts').then(m => { ${js} })`);
const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
/** The first visible, unobscured element: its centre and size. */
const hitBox = (p, selector) =>
  p.eval(`(() => {
  for (const el of document.querySelectorAll(${JSON.stringify(selector)})) {
    const r = el.getBoundingClientRect(), cx = r.x + r.width / 2, cy = r.y + r.height / 2;
    const hit = document.elementFromPoint(cx, cy);
    if (r.width > 0 && r.height > 0 && hit && el.contains(hit)) return { cx, cy, w: r.width, h: r.height };
  }
  return null;
})()`);
/** The bell: in the top bar, or (folded phone) in the sidebar. */
const findBell = async (p, touch = false) => {
  await sleep(200);
  if (!(await hitBox(p, ".notification-bell"))) {
    const menu = await wait(() => hitBox(p, '[aria-label="Open sidebar"]'));
    if (!menu) throw new Error("no way to the sidebar");
    if (touch) await p.tap(menu.cx, menu.cy);
    else await p.mouse(menu.cx, menu.cy);
  }
  const bell = await wait(() => hitBox(p, ".notification-bell"));
  if (!bell) throw new Error("no visible bell");
  return bell;
};
const openInbox = async (p, touch = false) => {
  const bell = await findBell(p, touch);
  if (touch) await p.tap(bell.cx, bell.cy);
  else await p.mouse(bell.cx, bell.cy);
  await p.waitFor(`!!document.querySelector('.notification-inbox')`);
  await wait(() => p.eval(`!document.querySelector('.notification-inbox .inbox-empty[role=status]')`));
};
const close = (p) => p.click(".notification-inbox .modal-close");
/** What came while the list is open waits behind "2 new". */
const showNew = async (p) => {
  await p.waitFor(`document.querySelector('.inbox-new')`);
  await sleep(300);
  await p.click('.inbox-new');
};
/** An entry's "…", and one thing in it. */
const option = async (p, id, label) => {
  await p.click(`[data-notification="${id}"] .inbox-more`);
  await p.waitFor(`document.querySelector('.menu-pop .menu-item')`);
  await p.clickText('.menu-pop .menu-item', label);
};
const item = (p, id) => p.eval(`(() => { const li = document.querySelector('[data-notification="${id}"]'); return li && { kind: li.dataset.kind, unread: li.classList.contains('unread'), waits: li.classList.contains('waits'), text: li.textContent, who: li.querySelector('strong').textContent, says: li.querySelector('.inbox-says').textContent, time: li.querySelector('time').textContent, under: li.closest('ul').previousElementSibling?.textContent }; })()`);
/** A moment today, as every list writes it. */
const clockOf = (at) => new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

run(async () => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const probe = await wsClient("Inbox fixture");
  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p, "Inbox desktop");
  await sleep(500);
  check(!(await p.eval(`!!document.querySelector('.notification-bell')`)), "a newcomer sees no bell: nothing has notified them yet");
  await notificationRaces(p);

  // A modern browser negotiates automatically; an untouched old connection
  // still cannot mistake an automatic item for an explicit agent message.
  const automatic = (await probe.rpc('mock_inbox', { add: { kind: 'error', source: 'chat', title: 'Synthetic failed run', body: 'PRIVATE_AUTOMATIC_DETAIL' } })).result;
  check(await wait(() => p.eval(`document.body.textContent.includes('Synthetic failed run')`)), 'a modern browser negotiates and receives typed automatic alerts');
  check(!probe.events.some(e => e.type === 'notification' && e.notification.id === automatic.id), 'an unnegotiated legacy connection receives no automatic payload');
  const oldPending = (await probe.rpc('pending_notifications')).result;
  check(!oldPending.new.some(n => n.id === automatic.id), 'legacy pending route also excludes automatic content');
  await probe.rpc('cancel_notification', { id: automatic.id });
  await wait(() => p.eval(`!document.querySelector('.notification-bell')`));

  // Browsers have no native preview/category settings. Their OS surface
  // uses generic automatic activity, never job names or report details.
  await p.eval(`(() => {
    window.__savedNotification = window.Notification;
    window.__automaticPosts = []; window.__closedNotifications = [];
    window.Notification = class { static permission = 'granted'; constructor(title, options) { this.tag = options.tag; window.__automaticPosts.push({ title, ...options }); } close() { window.__closedNotifications.push(this.tag); } };
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  })()`);
  await p.eval(`localStorage.setItem('tessera.browserNotifications', 'true')`);
  const generic = (await probe.rpc('mock_inbox', { add: { kind: 'error', source: 'chat', title: 'PRIVATE_JOB_NAME', body: 'PRIVATE_REPORT_DETAIL' } })).result;
  const osPost = await wait(() => p.eval(`window.__automaticPosts.find(n => n.tag === '${generic.source_key || `n${generic.id}`}')`));
  check(osPost?.title === 'Tessera' && osPost?.body === 'New activity. Open Tessera for details.', 'browser OS automatic alerts contain no private names/details', osPost);
  const privateMessage = (await probe.rpc('mock_inbox', { add: { private: true, alert_reason: 'requested', title: 'SECRET_PRIVATE_TITLE', body: 'SECRET_PRIVATE_BODY', from: 'SECRET_PRIVATE_SUBTITLE' } })).result;
  check(privateMessage.private && privateMessage.title === 'Tessera' && !privateMessage.body && !privateMessage.from, 'private wire payload is marked and redacted even for an explicit message', privateMessage);
  const privatePost = await wait(() => p.eval(`window.__automaticPosts.find(n => n.tag === 'n${privateMessage.id}')`));
  check(privatePost?.title === 'Tessera' && privatePost?.body === 'New activity. Open Tessera for details.', 'private browser OS payload is generic without session hydration', privatePost);
  const explicit = (await probe.rpc('mock_inbox', { add: { alert_reason: 'requested', title: 'SECRET_EXPLICIT_TITLE', body: 'SECRET_EXPLICIT_BODY', from: 'SECRET_EXPLICIT_SENDER' } })).result;
  const explicitPost = await wait(() => p.eval(`window.__automaticPosts.find(n => n.tag === '${explicit.source_key || `n${explicit.id}`}')`));
  check(explicitPost?.title === 'Tessera' && explicitPost?.body === 'New activity. Open Tessera for details.', 'browser OS explicit alerts are generic too', explicitPost);
  const source1 = (await probe.rpc('mock_inbox', { add: { title: 'First job result', source_key: 'job_fixture', urgent: true, alert_reason: 'requested' } })).result;
  const source2 = (await probe.rpc('mock_inbox', { add: { title: 'Updated job result', source_key: 'job_fixture', urgent: true, alert_reason: 'requested' } })).result;
  check(await wait(() => p.eval(`window.__automaticPosts.filter(n => n.tag === 'job_fixture').length === 2 && window.__closedNotifications.includes('job_fixture')`)), 'browser job alerts replace one stable card rather than stacking event ids');
  await probe.rpc('seen_notifications', { ids: [source1.id] });
  await sleep(150);
  check(await p.eval(`window.__closedNotifications.filter(tag => tag === 'job_fixture').length === 1`), 'stale read does not close the newer browser replacement');
  await probe.rpc('seen_notifications', { ids: [source2.id] });
  check(await wait(() => p.eval(`window.__closedNotifications.filter(tag => tag === 'job_fixture').length >= 2`)), 'reading elsewhere closes the actual browser OS notification');
  await probe.rpc('cancel_notification', { id: source1.id });
  await probe.rpc('cancel_notification', { id: source2.id });
  await probe.rpc('cancel_notification', { id: explicit.id });
  await probe.rpc('cancel_notification', { id: privateMessage.id });
  await p.eval(`localStorage.setItem('tessera.browserNotifications', 'false')`);
  await p.eval(`(() => { delete document.visibilityState; window.Notification = window.__savedNotification; delete window.__savedNotification; })()`);
  await probe.rpc('cancel_notification', { id: generic.id });
  await wait(() => p.eval(`!document.querySelector('.notification-bell')`));

  // Levels, exact repeats and one-tap source controls use the same inbox.
  const levelFirst = (await probe.rpc('mock_inbox', { add: { kind: 'message', title: 'Monitor report', body: 'Nothing changed', source: 'bot', source_key: 'bot_monitor', from: 'Monitor' } })).result;
  await probe.rpc('mock_inbox', { add: { kind: 'message', title: 'Monitor report', body: 'Nothing changed', source: 'bot', source_key: 'bot_monitor', from: 'Monitor' } });
  await inbox(p, `return m.refreshInbox()`);
  await openInbox(p);
  const twice = await wait(async () => { const e = await item(p, levelFirst.id); return e?.text.includes('×2') && e; });
  check(twice?.who === 'Monitor' && twice.says === 'Monitor report. Nothing changed' && !/Digest|Page|Silent|bot/.test(twice.text), 'an entry says whose news it is and what it says, nothing about levels; the same news again only counts', twice);
  check(await p.eval(`(() => { const r = document.querySelector('[data-notification="${levelFirst.id}"] .inbox-more').getBoundingClientRect(); return r.width >= 44 && r.height >= 44; })()`), 'its … has a 44 px target');
  await option(p, levelFirst.id, 'Mute');
  check(await wait(async () => (await probe.rpc('get_notification_policy')).result.sources.some(s => s.key === 'bot_monitor' && s.kind == null && s.level === 'silent')), 'Mute in it mutes this bot on the server');
  check(await wait(() => p.eval(`!!document.querySelector('[data-notification="${levelFirst.id}"] .inbox-muted')`)), 'the entry shows it');
  const muted = (await probe.rpc('mock_inbox', { add: { kind: 'message', title: 'A new report', body: 'Different text', source: 'bot', source_key: 'bot_monitor', from: 'Monitor' } })).result;
  check(muted.level === 'silent' && muted.reason === 'you muted it', 'mute applies to new text');
  const wanted = { title: 'Owner requested result', urgent: true, alert_reason: 'requested', source: 'bot', source_key: 'bot_monitor', from: 'Monitor' };
  check((await probe.rpc('mock_inbox', { add: wanted })).result.level === 'silent', '…and to all kinds of news from it');
  await option(p, levelFirst.id, 'Unmute');
  check(await wait(async () => !(await probe.rpc('get_notification_policy')).result.sources.length), 'Unmute, in the same place, ends it');
  check((await probe.rpc('mock_inbox', { add: { ...wanted, body: 'Once more' } })).result.level === 'page', '…and what was asked for alerts again');
  // Something routine waits for the summary: a scheduled task's update does by default.
  const routine = (await probe.rpc('mock_inbox', { add: { kind: 'message', title: 'Nightly check', body: 'All good', source: 'job', source_key: 'job_nightly', from: 'Nightly check' } })).result;
  check(routine.level === 'digest', 'a routine update waits for the summary', routine.level);
  const digest = (await probe.rpc('mock_digest')).result;
  check(digest?.kind === 'digest' && digest.level === 'digest' && !digest.quiet, 'one summary without a sound uses the normal delivery path');
  await showNew(p);
  const summary = await wait(() => item(p, digest.id));
  check(summary?.who === 'Daily summary' && /^\d+ updates?: .*Nightly check/.test(summary.says), 'the summary is an entry like the others, and says from whom', summary);
  check((await probe.rpc('mock_digest')).result === null, 'an empty summary sends nothing');
  // The same news again: the last one counts, for when and for where. In an open list no row moves under the finger.
  const rows = () => p.eval(`[...document.querySelectorAll('.notification-inbox [data-notification]')].map((e) => Number(e.dataset.notification))`);
  const stood = await rows();
  await probe.rpc('mock_inbox', { add: { kind: 'message', title: 'Monitor report', body: 'Nothing changed', source: 'bot', source_key: 'bot_monitor', from: 'Monitor' } });
  const thrice = await wait(async () => { const e = await item(p, levelFirst.id); return e?.text.includes('×3') && e; });
  check(thrice && stood.indexOf(levelFirst.id) > 1 && (await rows()).join() === stood.join(), 'the same news again while the list is open counts in its place', { thrice, stood, now: await rows() });
  await close(p);
  await openInbox(p);
  check((await rows())[0] === levelFirst.id, '…and stands on top when the list is opened again', { was: levelFirst.id, now: await rows() });
  await close(p);
  for (const n of (await probe.rpc('list_notification_inbox')).result) await probe.rpc('cancel_notification', { id: n.id });

  // Routine success is in the task run log and in one quiet row of its task: read from the start, told to nobody.
  const jobs = (await probe.rpc("list_jobs")).result;
  const job = jobs[0];
  await probe.rpc("run_job", { id: job.id });
  const runSid = (await probe.rpc("list_jobs")).result.find((x) => x.id === job.id).last_session;
  await wait(async () => (await probe.rpc('list_jobs')).result.find(x => x.id === job.id).last_status === 'ok', 20000);
  const ofRun = await wait(async () => { const l = (await probe.rpc('list_notification_inbox')).result.filter((n) => n.session_id === runSid || n.source_key === `job_${job.id}`); return l.length && l; });
  check(ofRun?.length === 1 && ofRun[0].level === 'silent' && ofRun[0].seen && await inbox(p, `return m.inboxUnread() === 0`), 'routine successful runs do not fill the bell: one quiet row of the task, which it does not count', ofRun);
  // A useful quiet job result, used below to exercise history and opening.
  const finished = (await probe.rpc('mock_inbox', { add: { kind: 'job', title: 'Scheduled result', session_id: runSid, quiet: true } })).result;
  check(await wait(() => inbox(p, `return m.inboxUnread() === 1`)), "the bell counts it");
  check(!(await p.eval(`[...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('Scheduled task finished'))`)), "…without a toast");
  const j = (await probe.rpc("list_jobs")).result.find((x) => x.id === job.id);
  check(j.last_status === "ok" && j.runs === 1 && !!j.last_end, "the job says how its last run went", j);
  const runs = (await probe.rpc("list_job_runs", { id: job.id })).result;
  check(runs.length === 1 && runs[0].outcome === "ok" && runs[0].session_id === runSid, "the run is logged with its chat", runs);
  const label = await p.eval(`document.querySelector('.notification-bell')?.getAttribute('aria-label')`);
  check(label === "Notifications, 1 unread", "the bell says how many are new", label);

  // Ctrl+K and Ctrl+, take the place of the open center (never beneath it).
  await openInbox(p);
  for (const [key, code, name, selector] of [["k", "KeyK", "command palette", ".palette"], [",", "Comma", "Settings", ".settings"]]) {
    await p.key(key, code, 2);
    check(await wait(() => p.eval(`!document.querySelector('.notification-inbox') && !!document.querySelector('${selector}')`)), `the ${name} takes the notification center's place`);
    await p.key("Escape");
    await sleep(250);
    await inbox(p, `m.setInboxOpen(false)`);
    await openInbox(p);
  }
  check((await item(p, finished.id))?.kind === "job", "the run's item shows as a scheduled task");

  // A reminder still to come, then delivered (unread).
  const reminder = (await probe.rpc("mock_notify", { session_id: SID, title: "Review the endpoint", body: "Before the release.", delay: 2 })).result;
  await showNew(p);
  const toCome = await wait(() => item(p, reminder.id));
  check(toCome?.under === "Later" && toCome.time === clockOf(reminder.due_at) && !toCome.unread, "a reminder still to come says so, and when", toCome);
  check(await wait(async () => { const i = await item(p, reminder.id); return i?.unread && !i.under; }, 6000), "…and is unread once it arrives, among the others", await item(p, reminder.id));
  // Things the server noticed itself: an approval that waited, helpers, a machine, an error.
  const added = {};
  for (const [kind, title] of [["approval", "Needs your approval"], ["helper", "2 helpers reported back"], ["machine", "Terminals turned on"], ["error", "Stopped by an error"]]) {
    added[kind] = (await probe.rpc("mock_inbox", { add: { kind, title, body: `${kind} body`, quiet: kind !== "machine", session_id: kind === "machine" ? null : SID } })).result;
  }
  await showNew(p);
  check(await wait(async () => (await item(p, added.error.id))?.kind === "error"), "every kind is listed with its own icon");
  const fresh = [await item(p, added.error.id), await item(p, added.machine.id)];
  check(fresh[0].time === clockOf(added.error.due_at) && fresh[1].time === clockOf(added.machine.due_at) && fresh.every((i) => i.under !== "Later"), "what has only just come has its moment, all in one way, and doesn't say it is still to come", fresh);
  check((await p.eval(`document.querySelectorAll('.inbox-list li').length`)) === 7, "all six are listed, and the quiet row of the task's last run");

  // Desktop, folded phone, unfolded phone; dark and light: it fits, nothing hides its controls.
  for (const [name, width, height] of [["desktop", 1440, 900], ["phone", 344, 882], ["fold", 884, 1104]]) {
    await p.viewport(width, height, name !== "desktop", 1);
    for (const theme of ["dark", "light"]) {
      await p.theme(theme);
      await sleep(250);
      check(await p.eval(`(() => { const x = document.querySelector('.notification-inbox').getBoundingClientRect(); return x.left >= -1 && x.right <= innerWidth + 1 && x.top >= -1 && x.bottom <= innerHeight + 1; })()`), `${name} ${theme}: it fits the screen`);
      check(await p.eval(`document.querySelector('.inbox-content').scrollWidth <= document.querySelector('.inbox-content').clientWidth + 1`), `${name} ${theme}: nothing sideways`);
      check(await p.eval(`(() => { const b = document.querySelector('.notification-inbox .modal-close').getBoundingClientRect(); return !!document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)?.closest('.notification-inbox'); })()`), `${name} ${theme}: its close button isn't covered`);
      const contrast = await p.eval(`(() => { const s = getComputedStyle(document.querySelector('.inbox-head strong')); return s.color !== getComputedStyle(document.querySelector('.notification-inbox')).backgroundColor; })()`);
      check(contrast, `${name} ${theme}: titles stand out`);
      // Leaving the phone layout starts the desktop modal's 340ms spring.
      // Check real geometry once it settles, not at the intermediate scale.
      const targets = `(() => { const controls = [...document.querySelectorAll('.inbox-toolbar button, .inbox-more')]; return controls.length > 0 && controls.every(el => { const r = el.getBoundingClientRect(); return r.width >= 44 && r.height >= 44; }); })()`;
      const targetOK = await wait(() => p.eval(targets));
      const dimensions = targetOK ? undefined : await p.eval(`[...document.querySelectorAll('.inbox-toolbar button, .inbox-more')].map(el => { const r = el.getBoundingClientRect(); return [el.textContent, r.width, r.height]; })`);
      check(targetOK, `${name} ${theme}: all inbox controls have at least 44px targets`, dimensions);
      await p.shot(`${SHOTS}/inbox-${name}-${theme}.png`);
    }
  }
  await p.theme("dark");
  await p.viewport(1440, 900);
  await sleep(250);

  // A tap opens its chat where it already is, and marks it read everywhere.
  const target = await ws(p, `m.newWorkspace(); const tile = m.openSession('${runSid}'); m.switchWorkspace(0); return tile;`);
  await p.click(`[data-notification="${finished.id}"] .inbox-item`);
  check(await wait(() => ws(p, `return m.paneSession(m.workspace.focused())?.info.id === '${runSid}'`)), "a tap opens the run's chat");
  check(await ws(p, `return m.workspace.focused() === '${target}' && m.workspace.active() !== 0`), "…in the tile that already shows it");
  check(await wait(async () => (await probe.rpc("list_notification_inbox")).result.find((n) => n.id === finished.id)?.seen), "…and it's read on the server");
  await ws(p, `m.switchWorkspace(0)`);
  await openInbox(p);
  // Read one, then the rest; clear the read ones.
  await p.click(`[data-notification="${added.machine.id}"] .inbox-item`);
  check(await wait(async () => (await item(p, added.machine.id))?.unread === false), "one tap on an item without a chat marks it read");
  await p.click(".inbox-tab:nth-child(2)");
  check((await p.eval(`[...document.querySelectorAll('.inbox-list li')].every((li) => li.classList.contains('unread'))`)), "Unread shows only new ones");
  await p.click(".inbox-read-all");
  check(await wait(() => p.eval(`document.querySelector('.inbox-empty')?.textContent.includes('Nothing new')`)), "Mark all read empties Unread");
  check(await wait(() => inbox(p, `return m.inboxUnread() === 0`)), "…and the count");
  await p.click(".inbox-tab:first-child");
  const before = await p.eval(`document.querySelectorAll('.inbox-list li').length`);
  await option(p, reminder.id, "Clear");
  check(await wait(async () => !(await item(p, reminder.id)) && (await p.eval(`document.querySelectorAll('.inbox-list li').length`)) === before - 1), "Clear in its … clears one read item");
  await p.click(".inbox-clear");
  check(await wait(() => p.eval(`!document.querySelector('.inbox-list li')`)), "Clear read clears the rest");
  check((await probe.rpc("list_notification_inbox")).result.length === 0, "…on the server too");
  await close(p);
  check(await wait(() => p.eval(`!document.querySelector('.notification-bell')`)), "an empty center: the bell goes again");

  // The count follows with this device's system notifications off, and quiet ones never toast.
  const me = (await probe.rpc("list_devices")).result.find((d) => d.name === "Inbox desktop");
  await probe.rpc("set_device_notify", { id: me.id, notify: false });
  await probe.rpc("mock_notify", { title: "Review one" });
  await probe.rpc("mock_inbox", { add: { kind: "job", title: "Scheduled task finished", body: "quiet run", quiet: true } });
  check(await wait(() => inbox(p, `return m.inboxUnread() === 2`)), "the count follows with system notifications off here");
  check(!(await p.eval(`[...document.querySelectorAll('.toast')].some((t) => /Review one|quiet run/.test(t.textContent))`)), "…and nothing pops up for it");
  await probe.rpc("set_device_notify", { id: me.id, notify: true });

  // A phone, folded and unfolded: the bell is reachable by touch and big enough for a finger.
  for (const [name, width, height] of [["phone", 344, 882], ["fold", 884, 1104]]) {
    await p.viewport(width, height, true, 1);
    await sleep(300);
    await ws(p, `m.openSession('${SID}')`);
    if (name === "phone") {
      const dot = await p.eval(`(() => { const b = [...document.querySelectorAll('.head-menu')].find((x) => x.getClientRects().length); return b ? getComputedStyle(b, '::after').content : null; })()`);
      check(dot && dot !== "none", "phone: the sidebar button shows a dot while something is unread", dot);
    }
    const bell = await findBell(p, true);
    check(bell.w >= 30 && bell.h >= 30, `${name}: the bell is a real touch target`, bell);
    if (name === "phone") {
      check(bell.w >= 40 && bell.h >= 40, "phone: 40 px or more in the sidebar", bell);
      await p.shot(`${SHOTS}/inbox-phone-bell.png`);
    }
    await p.tap(bell.cx, bell.cy);
    await p.waitFor(`!!document.querySelector('.notification-inbox .inbox-item')`);
    await p.shot(`${SHOTS}/inbox-${name}-touch.png`);
    await close(p);
  }
  // Opened wide, an entry's menu hangs from it: the back gesture closes the menu, then the list.
  await p.viewport(693, 769, true, 1);
  await sleep(300);
  await openInbox(p, true);
  const first = await p.eval(`document.querySelector('.inbox-list li').dataset.notification`);
  await p.click(`[data-notification="${first}"] .inbox-more`);
  await p.waitFor(`document.querySelector('.menu-pop:not(.as-sheet) .menu-item')`);
  await p.eval(`history.back()`);
  check(await wait(() => p.eval(`!document.querySelector('.menu-pop')`)) && await p.eval(`!!document.querySelector('.notification-inbox')`), "back closes an entry's menu, not the list with it");
  await p.eval(`history.back()`);
  check(await wait(() => p.eval(`!document.querySelector('.notification-inbox')`)), "…and once more the list");
  await p.viewport(1440, 900);
  await sleep(250);

  // A schedule that ends by itself shows why.
  const once = (await probe.rpc("save_job", { job: { name: "One-off check", schedule: "@every 1h", prompt: "Check once", cwd: "", enabled: true, permission: "auto", max_runs: 1 } })).result;
  await probe.rpc("run_job", { id: once.id });
  const ended = await wait(async () => (await probe.rpc("list_jobs")).result.find((x) => x.id === once.id && x.ended));
  check(ended && !ended.enabled && ended.ended === "it ran once, as set", "a one-off ends its own schedule", ended);
  check(await wait(async () => (await probe.rpc("list_notification_inbox")).result.some((n) => n.title === "Scheduled task ended")), "…and says so in the center");
  await sidebarPick(p, "jobs");
  await sleep(300);
  check(await wait(() => p.eval(`[...document.querySelectorAll('.sidebar .srow')].some((r) => r.textContent.includes('One-off check') && r.textContent.includes('Ended'))`)), "the sidebar's row says ended, not paused");
  await p.clickText(".sidebar .srow-main", "One-off check");
  await p.waitFor(`document.querySelector('.job-editor-view .form-run')`, 8000);
  const view = await p.eval(`(() => { const t = (s) => document.querySelector('.job-editor-view ' + s)?.innerText.trim() ?? ''; return { run: t('.form-run-line'), when: t('.job-next-runs'), more: t('.form-more-sum') }; })()`);
  check(/^(Finished|Working|Thinking|Running)/.test(view.run) && view.when.startsWith("Ended: it ran once, as set") && view.more.includes("1 run at most"), "its own view says how the last run went, its limit and why it ended", view);
  await openMore(p);
  check(await chosen(p, "Ends") === "After some runs" && await written(p, "At most this many runs") === "1" && await p.eval(`document.querySelector('#task-limits').innerText.includes('1 so far')`), "…and its editor offers the limits, with the runs so far", await p.eval(`document.querySelector('#task-limits')?.innerText`));
  await p.shot(`${SHOTS}/inbox-job-ended.png`);
  await p.key("Escape");
  await sleep(300);
  const refused = await probe.rpc("save_job", { job: { ...ended, enabled: true } });
  check(refused.error && /max_runs/.test(refused.error.message), "turning it on again needs a higher limit", refused.error);
  const kept = (await probe.rpc("save_job", { job: { name: ended.name, schedule: ended.schedule, prompt: ended.prompt, cwd: ended.cwd, enabled: false, permission: "auto", id: ended.id } })).result;
  check(kept.max_runs === 1, "an older app leaving the limit out keeps it", kept);

  // Continue the same run after a user Stop: it is working again, not
  // still "stopped"; no concurrent Run now and no second history row.
  await sidebarPick(p, "jobs");
  await sleep(300);
  await p.clickText(".sidebar .srow-main", job.name);
  const lastRun = (says) => p.waitFor(`${says}.test(document.querySelector('.job-editor-view .form-run-line')?.innerText.trim() ?? '')`);
  await lastRun(/^Finished/);
  const live = (await probe.rpc("run_job", { id: job.id })).result;
  const overlap = await probe.rpc("run_job", { id: job.id });
  check(!!overlap.error && overlap.error.message.includes("still working"), "Run now cannot overlap the working run");
  await probe.rpc("abort", { session_id: live.id });
  await lastRun(/^Stopped by you/);
  await probe.rpc("send", { session_id: live.id, content: [{ type: "text", text: "Continue that check." }], delivery: "follow_up", attachments: [] });
  await lastRun(/^(?!Stopped|Finished|Failed)\S/);
  const workingRuns = (await probe.rpc("list_job_runs", { id: job.id })).result;
  check(workingRuns[0]?.session_id === live.id && workingRuns[0]?.outcome === "running" && !workingRuns[0]?.ended_at, "continuing clears the run's end, not its original start");
  check((await probe.rpc("list_jobs")).result.find((j) => j.id === job.id)?.runs === 2, "continuing does not count another scheduled run");
  await probe.rpc("abort", { session_id: live.id });
  const stoppedRuns = (await probe.rpc("list_job_runs", { id: job.id })).result;
  check(stoppedRuns.length === 2 && stoppedRuns[0]?.outcome === "stopped", "continued run keeps one history row");
  // One that failed says why, and its time is the same at the top and in its row.
  await probe.rpc("run_job", { id: job.id, fails: "The model is overloaded." });
  await lastRun(/^Failed/);
  const failedAt = (await probe.rpc("list_jobs")).result.find((j) => j.id === job.id).last_end;
  await openMore(p);
  const told = `(() => { const says = (s) => document.querySelector(s)?.innerText.replace(/\\s+/g, ' ').trim(), row = '.form-runs .form-run-row'; return [says('.form-run-line'), says(row + ' .form-run-words'), says(row + ' time'), Date.parse(document.querySelector(row + ' time')?.dateTime)]; })()`;
  check(await wait(async () => { const [top, row, when, at] = await p.eval(told); return top === "Failed just now: The model is busy" && row === "Failed: The model is busy" && when === clockOf(failedAt) && at === failedAt; }), "a run that failed says why, at the top and in its row, with one time", [...await p.eval(told), failedAt]);
  await p.shot(`${SHOTS}/inbox-job-failed.png`);
  await p.key("Escape");
  await sleep(250);

  // Who sees what: a private chat's items are its device's alone.
  const privateChat = await p.eval(`__mod('lib/store.ts').then(m => m.api.createSession({ private: true }))`);
  const secret = await p.eval(`__mod('lib/store.ts').then(m => m.call({ method: 'send_notification', params: { session_id: '${privateChat.id}', title: 'Personal reminder', body: 'Private message', delay_secs: 0 } }))`);
  await openInbox(p);
  check(await wait(async () => !!(await item(p, secret.id))), "its own device sees a private chat's");
  await close(p);
  const other = await device();
  await other.viewport(344, 882, true, 1);
  await signIn(other, "Other phone");
  await ws(other, `m.openSession('${SID}')`);
  await openInbox(other, true);
  check(!(await other.eval(`document.querySelector('.notification-inbox').textContent.includes('Private message')`)), "another device doesn't");
  const denied = await other.eval(`__mod('lib/store.ts').then(async m => { try { await m.call({ method: 'seen_notifications', params: { ids: [${secret.id}] } }); return 'allowed'; } catch (e) { return e.code; } })`);
  check(denied === "not_found", "…nor can act on it by id", denied);
  await close(other);

  // What was answered doesn't ask any more, wherever it was answered.
  const asker = "ses_bell_asks";
  await mock("/__mock/live-wall", { phase: "seed", id: asker, title: "Garden plan", notes: 0, steps: 0, elapsed: 60_000 });
  await mock("/__mock/live-wall", { phase: "approve" });
  const asks = (await probe.rpc("mock_inbox", { waits: asker })).result;
  await openInbox(p);
  const asking = await wait(() => item(p, asker));
  check(asking?.who === "Garden plan" && asking.says === "Change files?" && asking.waits && asking.under === "Needs you" && !(await item(p, asks.id)), "what waits says once, on top, whose chat it is and what it wants", asking);
  const request = probe.events.filter((e) => e.type === "approval_requested" && e.session_id === asker).at(-1).request;
  await probe.rpc("respond_approval", { session_id: asker, request_id: request.id, decision: "deny" });
  check(await wait(async () => !(await item(p, asker)) && !(await item(p, asks.id))), "answered on another device, it goes from this one's list");
  check(!(await probe.rpc("list_notification_inbox")).result.some((n) => n.id === asks.id), "…and from the server");
  await close(p);

  // A chat that is on the screen: its reply is never unread, not even for a moment. (The other phone's page has the keyboard.)
  await p.send("Page.bringToFront");
  await ws(p, `m.openSession('${SID}', { pane: m.workspace.focused() })`);
  await inbox(p, `return m.readNotifications(m.inboxItems().filter((n) => n.sent && !n.seen).map((n) => n.id))`);
  await wait(() => inbox(p, `return m.inboxUnread() === 0`));
  const counted = p.eval(`(async () => { const m = await __mod('lib/notificationInbox.ts'); const seen = new Set(), end = Date.now() + 2500; while (Date.now() < end) { seen.add(m.inboxUnread()); await new Promise((r) => setTimeout(r, 30)); } return [...seen]; })()`);
  await sleep(200);
  const watched = (await probe.rpc("mock_inbox", { add: { kind: "finished", title: "Finished", body: "Worked for 4s. The beds are planned.", session_id: SID, quiet: true } })).result;
  check((await counted).join() === "0", "a reply in a chat on the screen never counts as unread", await counted);
  // (The server keeps no quiet news that was seen as it came.)
  const left = (await probe.rpc("list_notification_inbox")).result.find((n) => n.id === watched.id);
  check(!left, "…and leaves the list on every device: it was seen as it came", left);

  // Mute stands in the chat's own menu too, with the way back in the same place.
  await sidebarPick(p, "chats");
  await sleep(300);
  const own = async (label) => {
    await p.rested();
    await p.eval(`(() => { const e = [...document.querySelectorAll('.sidebar .srow')].find((r) => r.textContent.includes('Garden plan')), b = e.getBoundingClientRect(); e.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: b.x + 24, clientY: b.y + 10 })); })()`);
    await p.waitFor(`document.querySelector('.menu-pop .menu-item')`);
    await p.clickText('.menu-pop .menu-item', label);
  };
  await own("Mute");
  const quieted = await wait(async () => (await probe.rpc("get_notification_policy")).result.sources.find((r) => r.key === asker));
  check(quieted?.level === "silent" && quieted.kind == null && quieted.name === "Garden plan", "Mute in a chat's own menu mutes the chat", quieted);
  check(await wait(() => p.eval(`[...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('“Garden plan” is muted') && t.textContent.includes('Undo'))`)), "…and says so, with Undo");
  check((await probe.rpc("mock_inbox", { add: { kind: "approval", title: "Needs your approval", session_id: asker } })).result.level === "silent", "…its questions wait in the list");
  await own("Unmute");
  check(await wait(async () => !(await probe.rpc("get_notification_policy")).result.sources.length), "Unmute stands in its place");

  // A chat gone after the list came: says so, opens nothing.
  const temp = (await probe.rpc("create_session", { title: "Temporary task" })).result;
  const stale = (await probe.rpc("mock_notify", { session_id: temp.id, title: "Open temporary task" })).result;
  await openInbox(p);
  await wait(async () => !!(await item(p, stale.id)));
  await probe.rpc("mock_inbox", { missing: temp.id });
  await p.click(`[data-notification="${stale.id}"] .inbox-item`);
  check(await wait(() => p.eval(`document.querySelector('.inbox-error')?.textContent.includes("isn't here any more")`)), "a chat that's gone: it says so");
  await p.shot(`${SHOTS}/inbox-gone-chat.png`);
  check((await inbox(p, `return m.inboxItems().length`)) > 0, "history before signing out");
  await p.eval(`Promise.all([__mod('lib/app.ts'), __mod('lib/savedServers.ts')]).then(([a, f]) => f.removeServer(a.activeServer().id))`);
  check(await inbox(p, `return m.inboxItems().length === 0 && !m.inboxOpen()`), "signing out clears it and closes it");
  check(!(await p.eval(`document.body.textContent.includes('Private message')`)), "…leaving nothing private on screen");


  // A read/clear based on device B's old content cannot eat revision B2.
  const oldRevision = (await probe.rpc('mock_inbox', { add: { session_id: runSid, kind: 'helper', quiet: true, title: 'Old report', replace: 'same' } })).result;
  const newRevision = (await probe.rpc('mock_inbox', { add: { session_id: runSid, kind: 'helper', quiet: true, title: 'New report', replace: 'same' } })).result;
  check(oldRevision.id !== newRevision.id, 'changed activity has a new revision id');
  await probe.rpc('seen_notifications', { ids: [oldRevision.id], session_id: null });
  await probe.rpc('clear_notifications', { ids: [oldRevision.id] });
  const revision = (await probe.rpc('list_notification_inbox')).result.find((n) => n.id === newRevision.id);
  check(!!revision && !revision.seen && revision.title === 'New report', 'a stale read/clear leaves the new revision unread');

  await p.send('Emulation.setTimezoneOverride', { timezoneId: 'America/New_York' });
  const dateLimits = await p.eval(`__mod('components/JobEditor.tsx').then(m => ['2026-03-08', '2026-11-01'].map(d => new Date(m.nextLocalMidnight(d)).toISOString()))`);
  check(dateLimits[0] === '2026-03-09T04:00:00.000Z' && dateLimits[1] === '2026-11-02T05:00:00.000Z', 'date picker ends at next local midnight across 23h/25h days', dateLimits);
  await p.send('Emulation.setTimezoneOverride', { timezoneId: '' });
  // A server from before an entry's two lines: who sent it, and its text.
  await probe.rpc("mock_inbox", { no_lines: true });
  const plain = (await probe.rpc("mock_notify", { session_id: asker, title: "Frost tonight", body: "Cover the tomatoes." })).result;
  await openInbox(other, true);
  const bare = await wait(() => item(other, plain.id));
  check(plain.who === undefined && bare?.who === "Garden plan" && bare.says === "Cover the tomatoes.", "a server from before the two lines: the sender's name and its text", { plain, bare });
  await close(other);
  await probe.rpc("mock_inbox", { no_lines: false });
  // An older server: no center (no bell), everything else as before.
  await probe.rpc("mock_inbox", { legacy: true });
  const legacy = await device();
  await legacy.viewport(1440, 900);
  await signIn(legacy, "Older server");
  await sleep(600);
  check(await inbox(legacy, `return m.inboxStatus() === 'unsupported'`), "an older server: the center knows it isn't there");
  check(!(await legacy.eval(`!!document.querySelector('.notification-bell')`)), "…and shows no bell");
  await probe.rpc("mock_notify", { title: "Old server reminder", body: "Toasts still work." });
  check(await wait(() => legacy.eval(`document.body.textContent.includes('Old server reminder')`)), "…and its messages still pop up");
  await probe.rpc("mock_inbox", { legacy: false });
  check(p.errors.length === 0 && other.errors.length === 0 && legacy.errors.length === 0, "no page errors", [...p.errors, ...other.errors, ...legacy.errors]);
  probe.close();
  await finish(p, other, legacy);
});
