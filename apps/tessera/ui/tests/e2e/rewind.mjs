// Rewind, end to end against the mock: "Edit" in the menu of your messages, the dry-run
// preview where files changed, confirming (rows fade, transcript trimmed without re-mounting what
// stays, composer refilled, toast with Open, the "(rewound)" chat in the archive), "Edit" where no
// file changed (no preview, with Undo),
// the event on a second client, busy/private/subagent rules, files-only rewinds,
// images coming back, touch long-press, and the sheet at phone/foldable/desktop
// sizes in both themes.
import zlib from "node:zlib";
import { SHOTS, check, device, finish, mock, readEarlier, run, signIn, sleep, unfold, wsClient } from "./cdp.mjs";
import { offlineRewindCases } from "./rewind-offline.mjs";

const SID = "ses_7d3a91e5c4b2"; // "Add a /healthz endpoint"
const MSG1 = "Add a /healthz endpoint"; // as it is read: what stands between two backticks is drawn as code
const MSG2 = "Also add a readiness probe";
/** A small mosaic of gold and stone tiles, as a real PNG (base64). */
function mosaicPng(n = 48, cell = 8) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(n, 0);
  ihdr.writeUInt32BE(n, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rows = [];
  for (let y = 0; y < n; y++) {
    const row = [0];
    for (let x = 0; x < n; x++) {
      const gold = (Math.floor(x / cell) * 7 + Math.floor(y / cell) * 3) % 5 === 0;
      row.push(...(gold ? [212, 175, 95] : [60 + ((x / cell) | 0) * 6, 55 + ((y / cell) | 0) * 5, 49]));
    }
    rows.push(Buffer.from(row));
  }
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}
const PNG = mosaicPng();

/** The tile under test (by id: the shared mosaic can move focus to another device's tile). */
const R = `(document.querySelector('[data-pane-id="' + window.__paneFor + '"]') || document.querySelector('.pane.focused'))`;
async function openChat(p, sid) {
  await p.eval(`__mod('lib/workspace.ts').then(m => { window.__paneFor = m.openSession('${sid}', { pane: window.__paneFor || m.workspace.focused() }); })`);
  // A subagent's task is written by the chat that started it (an authored message), not the user.
  await p.waitFor(`${R}.querySelector('.transcript .msg-user, .transcript .msg-authored')`, 8000);
  await sleep(600);
  const pane = await p.eval(`${R}.dataset.paneId`);
  await readEarlier(p, `[data-pane-id="${pane}"] .transcript`);
}
const msgEl = (text) => `[...${R}.querySelectorAll('.msg-user')].find(e => e.textContent.includes(${JSON.stringify(text)}))`;
const bubble = async (p, text) => {
  const pane = await p.eval(`${R}.dataset.paneId`);
  await readEarlier(p, `[data-pane-id="${pane}"] .transcript`);
  return p.eval(`(() => { const el = ${msgEl(text)}; if (!el) return null; el.scrollIntoView({ block: 'center' }); const r = el.querySelector('.bubble').getBoundingClientRect(); return { x: r.x + Math.min(60, r.width / 2), y: r.y + r.height / 2 }; })()`);
};
/** The sign for the rest beside Copy, on one of your messages. */
const moreBtn = (p, text) =>
  p.eval(`(() => { const el = ${msgEl(text)}; const b = el?.querySelector('.msg-more'); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, tip: b.dataset.tip, beside: !!b.parentElement.querySelector('[aria-label="Copy message"]'), signs: b.parentElement.querySelectorAll('button').length, shown: getComputedStyle(el.querySelector('.msg-actions')).opacity }; })()`);
const menuItems = async (p) => {
  await p.waitFor(`document.querySelector('.menu-pop .menu-item')`, 4000);
  await sleep(200);
  return p.eval(`[...document.querySelectorAll('.menu-pop .menu-item')].map(m => { const r = m.getBoundingClientRect(); return { label: m.querySelector('.menu-label')?.textContent, desc: m.querySelector('.menu-desc')?.textContent, disabled: m.disabled || m.getAttribute('aria-disabled') === 'true', x: r.x + r.width / 2, y: r.y + r.height / 2 }; })`);
};
/** The chat a rewind keeps, wherever this device has it. */
const keptChat = (p, title) => p.eval(`__mod('lib/store.ts').then(m => { const i = Object.values(m.state.sessions).map(s => s?.info).find(i => i?.title === ${JSON.stringify(title)}); return i ? { archived: !!i.archived, parent: i.parent_id, id: i.id } : null; })`);
const hover = async (p, x, y) => {
  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await sleep(120);
};
const tooltip = (p) => p.eval(`document.querySelector('.tooltip')?.textContent ?? null`);
const dialogState = (p) =>
  p.eval(`(() => { const d = document.querySelector('.rewind-dialog'); if (!d) return null; const r = d.getBoundingClientRect(); return {
    quote: d.querySelector('.rewind-quote-text')?.textContent ?? '',
    toggles: [...d.querySelectorAll('.rewind-opt .toggle')].map(t => t.getAttribute('aria-checked') + (t.disabled ? '/disabled' : '')),
    desc: [...d.querySelectorAll('.rewind-opt-desc')].map(x => x.textContent),
    groups: Object.fromEntries([...d.querySelectorAll('.rewind-group')].map(g => [g.querySelector('.rewind-group-label').textContent, [...g.querySelectorAll('.rewind-file')].map(f => f.title)])),
    reasons: [...d.querySelectorAll('.rewind-why')].map(x => x.textContent),
    notes: [...d.querySelectorAll('.rewind-notes li')].map(x => x.textContent),
    warning: d.querySelector('.rewind-notice-title')?.textContent ?? '',
    commands: [...d.querySelectorAll('.rewind-notice li')].map(l => l.textContent),
    kept: d.querySelector('.rewind-kept')?.textContent ?? null,
    moved: d.querySelector('.rewind-moved')?.textContent ?? null,
    more: [...d.querySelectorAll('.rewind-more')].map(b => b.textContent),
    blocked: d.querySelector('.rewind-blocked')?.textContent ?? null,
    go: { disabled: d.querySelector('.rewind-go').disabled, focused: document.activeElement === d.querySelector('.rewind-go') },
    rect: { top: r.top, bottom: r.bottom, left: r.left, right: r.right, vw: innerWidth, vh: innerHeight },
  }; })()`);
// Read in place. p.box() scrolls its target into view and would mask a clipped command.
const checkCommandsVisible = async (p, label, onOpen) => {
  const layout = await p.eval(`(() => {
    const d = document.querySelector('.rewind-dialog');
    const body = d.querySelector('.rewind-body');
    const { top, bottom } = body.getBoundingClientRect();
    const foot = d.querySelector('.rewind-foot').getBoundingClientRect().top;
    const rows = [...d.querySelectorAll('.rewind-notice code')].map(c => c.getBoundingClientRect().toJSON());
    return { top, bottom: Math.min(bottom, foot), rows, overflow: body.scrollWidth - body.clientWidth, scrollTop: body.scrollTop };
  })()`);
  const visible = layout.rows.length === 2 && layout.rows.every(r => r.height > 0 && r.top >= layout.top && r.bottom < layout.bottom);
  check(visible && layout.overflow === 0 && (!onOpen || layout.scrollTop === 0),
    `${label} ${onOpen ? "on open" : "after scrolling"}: both commands fit above the footer without sideways scrolling`, layout);
};
const askFor = async (p, sid, text) => {
  const seq = await p.eval(`Number(${msgEl(text)}?.dataset.seq)`);
  await p.eval(`(async () => { const w = await __mod('lib/workspace.ts'); (await __mod('lib/rewind.ts')).openRewind('${sid}', ${seq}, window.__paneFor || w.workspace.focused()); })()`);
  return seq;
};
const openDialogFor = async (p, sid, text) => {
  const seq = await askFor(p, sid, text);
  await p.waitFor(`document.querySelector('.rewind-dialog .rewind-preview')`, 6000);
  await sleep(450);
  return seq;
};
/** Watch a tile's transcript: rows marked leaving, skeletons, and a kept row's identity. */
const watch = (p, keepSeq) =>
  p.eval(`(() => {
    const inner = ${R}.querySelector('.transcript-inner');
    inner.querySelector('[data-seq="${keepSeq}"]').closest('.item').dataset.keep = '1';
    window.__rw = { leaving: 0, skeleton: false };
    new MutationObserver(ms => { for (const m of ms) if (m.target.classList?.contains('leaving')) window.__rw.leaving++; })
      .observe(inner, { attributes: true, subtree: true, attributeFilter: ['class'] });
    new MutationObserver(() => { if (${R}.querySelector('.skeleton')) window.__rw.skeleton = true; })
      .observe(document.body, { childList: true, subtree: true });
  })()`);
const tileState = (p, sid) =>
  p.eval(`(async () => {
    const w = await __mod('lib/workspace.ts'); const st = await __mod('lib/store.ts');
    const s = st.state.sessions['${sid}'];
    const f = window.__paneFor || w.workspace.focused();
    return {
      last: s?.entries.at(-1)?.seq ?? 0, count: s?.entries.length ?? 0, rewind: s?.rewind ?? null,
      msgs: [...${R}.querySelectorAll('.msg-user')].map(e => e.textContent.slice(0, 48)),
      harness: [...${R}.querySelectorAll('.harness')].map(e => e.textContent.slice(0, 80)),
      draft: w.getDraft(f),
      ta: ${R}.querySelector('.composer textarea')?.value ?? null,
      focusedTa: document.activeElement === ${R}.querySelector('.composer textarea'),
      atts: [...${R}.querySelectorAll('.composer .attachment img, .composer .file-chip')].length,
      hero: !!${R}.querySelector('.hero'),
      toasts: [...document.querySelectorAll('.toast')].map(t => t.querySelector('.toast-msg').textContent),
      kept: !!${R}.querySelector('[data-keep="1"]'),
      rw: window.__rw ?? null,
      branch: [...document.querySelectorAll('.sidebar .srow')].filter(r => r.textContent.includes('(rewound)')).map(r => ({ text: r.querySelector('.srow-title').textContent, fork: r.querySelector('.srow-lead svg')?.innerHTML.includes('circle') ?? false, title: r.querySelector('.srow-main').title })),
    };
  })()`);

run(async () => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");

  // ── desktop: preview, confirm, trim, composer, toast, branch; a second client gets the event ──
  const a = await device();
  await a.viewport(1440, 900);
  await signIn(a, "Desk A");
  await openChat(a, SID);
  await sleep(1500); // the mosaic is shared: B gets the same tile
  const b = await device();
  await b.viewport(1440, 900);
  await signIn(b, "Desk B");
  await sleep(1500);
  // B's sign-in adds its own empty tile to the shared mosaic: close it, so both show just this chat.
  await b.eval(`__mod('lib/workspace.ts').then(m => { for (const id of m.workspace.order()) { const c = m.workspace.panes[id].content; if (c.type === 'chat' && !c.sessionId) m.closePane(id); } })`);
  await sleep(1500);
  for (const p of [a, b]) await p.eval(`__mod('lib/workspace.ts').then(m => { window.__paneFor = m.paneShowing('${SID}'); m.focusPane(window.__paneFor); })`);
  await b.waitFor(`${msgEl(MSG2)}`, 8000);
  await sleep(600);

  const bx = await bubble(a, MSG2);
  await hover(a, bx.x, bx.y);
  await sleep(400);
  const hidden = await a.eval(`getComputedStyle(${msgEl(MSG1)}.querySelector('.msg-actions')).opacity`);
  const btn = await moreBtn(a, MSG2);
  await hover(a, btn.x, btn.y);
  await sleep(700);
  const shown = await moreBtn(a, MSG2);
  check(hidden === "0" && shown.shown === "1" && shown.beside && shown.signs === 2, "hovering your message shows Copy and one more sign for the rest (others stay quiet)", { hidden, shown });
  check((await tooltip(a)) === "More", "its tooltip says “More”", await tooltip(a));
  await a.shot(`${SHOTS}/desktop-message-action-dark.png`, { x: 280, y: Math.max(0, btn.y - 120), width: 900, height: 220 });
  await a.mouse(btn.x, btn.y);
  const offered = await menuItems(a);
  check(offered.map((m) => m.label).join() === "Edit,Branch from here" && !offered[0].disabled && offered[0].desc === "Nothing changes before you send it", "it offers Edit and Branch from here, and says what Edit does", offered);
  await a.shot(`${SHOTS}/desktop-message-menu-dark.png`, { x: 280, y: Math.max(0, btn.y - 120), width: 900, height: 320 });
  await a.key("Escape", "Escape", 0, 27);
  await sleep(200);
  await askFor(a, SID, MSG2);
  await a.waitFor(`document.querySelector('.rewind-dialog')`, 3000);
  const loading = await a.eval(`!!document.querySelector('.rewind-chunk [aria-busy="true"]') || !!document.querySelector('.rewind-dialog .rewind-loading') || !!document.querySelector('.rewind-dialog .rewind-preview')`);
  check(loading, "the dialog opens at once (loading code, checking, then the preview)");
  await a.waitFor(`document.querySelector('.rewind-dialog .rewind-preview')`, 5000);
  await sleep(450);
  const d = await dialogState(a);
  check(d.quote.startsWith(MSG2), "it quotes the message it goes back before", d.quote);
  check(d.toggles.join() === "true,true", "both toggles start on: this preview has file changes", d.toggles);
  check(/everything after it: 11 messages/.test(d.desc[0]), "it says how many messages go", d.desc[0]);
  check(d.groups.Restored?.join() === "crates/server/src/router.rs" && d.groups.Removed?.join() === "crates/server/tests/ready.rs", "files to restore and to delete, grouped", d.groups);
  check(d.groups["Left as they are"]?.join() === "crates/server/src/ready.rs" && /changed since it wrote it/.test(d.reasons[0] ?? ""), "skipped files with their reason", { g: d.groups, r: d.reasons });
  check(d.notes.length === 1 && /rewinding would overwrite/.test(d.notes[0]), "the server's note about later changes", d.notes);
  check(d.commands.length === 2 && d.commands[0].includes("rustfmt") && d.commands[1].includes("cargo test"), "shell commands that won't be undone", d.commands);
  check(/^2 commands .*won’t be undone/.test(d.warning), "the warning counts the commands that won’t be undone", d.warning);
  check(/goes to the archive/.test(d.kept ?? "") && /comes back to the message box/.test(d.kept ?? ""), "it says that the chat as it is goes to the archive and the message to the message box", d.kept);
  check(!d.go.disabled && d.go.focused, "Rewind is ready and focused (Enter confirms)", d.go);
  await a.shot(`${SHOTS}/desktop-dialog-dark.png`);
  await a.theme("light");
  await sleep(250);
  await a.shot(`${SHOTS}/desktop-dialog-light.png`);
  await a.theme("dark");

  // Turning "Rewind conversation" off changes the words; the button still works for files.
  await a.clickText(".rewind-dialog .rewind-opt-title", "Rewind conversation");
  await sleep(150);
  const off = await dialogState(a);
  check(off.toggles[0] === "false" && /Keeps the conversation/.test(off.desc[0]) && off.kept === null && !off.go.disabled, "conversation off: it keeps the chat and still offers the files", off);
  await a.clickText(".rewind-dialog .rewind-opt-title", "Restore files");
  await sleep(150);
  check((await dialogState(a)).go.disabled, "both off: nothing to do, Rewind is disabled");
  await a.clickText(".rewind-dialog .rewind-opt-title", "Rewind conversation");
  await a.clickText(".rewind-dialog .rewind-opt-title", "Restore files");
  await sleep(150);

  await watch(a, 1);
  await watch(b, 1);
  await a.click(".rewind-dialog .rewind-go");
  // Looked at right away: the fade lasts REWIND_FADE_MS (200 ms), and on a slow
  // test machine a fixed pause plus the look itself can outlast it.
  const mid = await a.eval(`({ label: document.querySelector('.rewind-go')?.textContent, leaving: ${R}.querySelectorAll('.item.leaving').length })`);
  check(mid.leaving > 0 && mid.label === "Rewinding…", "while it works, the rows being rewound fade out", mid);
  await a.waitFor(`!document.querySelector('.rewind-dialog')`, 6000);
  await sleep(900);
  const A1 = await tileState(a, SID);
  check(A1.last === 10 && !A1.msgs.some((m) => m.includes(MSG2)) && A1.msgs.length === 1, "the transcript is trimmed to just before the message", A1);
  check(A1.kept && !A1.rw.skeleton && A1.rewind === null, "what stays is never re-rendered (no flicker, no skeleton)", A1.rw);
  check(A1.draft.startsWith(MSG2) && A1.ta?.startsWith(MSG2) && A1.focusedTa, "your message is back in the composer, focused, to edit and send", { draft: A1.draft, focused: A1.focusedTa });
  const toastMsg = A1.toasts.find((t) => t.includes("restored")) ?? "";
  check(toastMsg === "1 file restored · 1 new file removed · the earlier version is in the archive", "the toast says what happened, in full", toastMsg);
  const keptA = await keptChat(a, "Add a /healthz endpoint (rewound)");
  check(A1.branch.length === 0 && keptA?.archived && keptA.parent === SID, "the chat as it was is in the archive, branched from this one, and takes no row in the sidebar", { branch: A1.branch, keptA });
  await a.shot(`${SHOTS}/desktop-after-dark.png`);

  await b.waitFor(`!${msgEl(MSG2)}`, 5000);
  await sleep(700);
  const B1 = await tileState(b, SID);
  check(B1.last === 10 && B1.rw.leaving > 0 && B1.kept && !B1.rw.skeleton, "the other device fades the rows out, trims and keeps the rest mounted", B1);
  check(B1.draft === "" && B1.branch.length === 0, "the other device gets neither the draft nor another row in the list", { draft: B1.draft, branch: B1.branch });
  await b.shot(`${SHOTS}/desktop-second-client-dark.png`);
  console.log("errors B", b.errors);
  await b.close();

  // "Open" in the toast opens the full history in a new tile.
  await a.clickText(".toast .btn", "Open");
  await sleep(1200);
  const opened = await a.eval(`(async () => { const w = await __mod('lib/workspace.ts'); const pane = w.paneShowing(w.paneSession(w.workspace.focused())?.info.id ?? ''); const s = w.paneSession(w.workspace.focused()); return { title: s?.info.title, parent: s?.info.parent_id, n: s?.entries.length, other: pane !== window.__paneFor, has: [...document.querySelectorAll('.pane.focused .msg-user')].some(e => e.textContent.includes(${JSON.stringify(MSG2)})) }; })()`);
  check(opened.title === "Add a /healthz endpoint (rewound)" && opened.parent === SID && opened.n === 21 && opened.other && opened.has, "Open shows the kept full chat in a new tile beside it", opened);
  await a.shot(`${SHOTS}/desktop-branch-open-dark.png`);
  await a.eval(`__mod('lib/workspace.ts').then(m => { m.closePane(m.workspace.focused()); m.focusPane(window.__paneFor); })`);
  await sleep(400);

  // ── busy: Edit is there, and nothing of it reaches the chat; the server says what would go, but takes nothing back ──
  await a.eval(`(async () => { const w = await __mod('lib/workspace.ts'); w.setDraft(w.workspace.focused(), ''); })()`);
  await a.eval(`__mod('lib/store.ts').then(m => m.api.send('${SID}', [{ type: 'text', text: 'stream a long answer please' }], 'auto'))`);
  await a.waitFor(`${R}.querySelector('.composer.busy')`, 5000);
  await sleep(500);
  // The view follows the streaming answer; a notch up stops that, as a reader reaching back would.
  const bx1 = await bubble(a, MSG1);
  await a.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: bx1.x, y: bx1.y, deltaX: 0, deltaY: -40 });
  await sleep(400);
  const bx2 = await bubble(a, MSG1);
  await hover(a, bx2.x, bx2.y);
  const busyBtn = await moreBtn(a, MSG1);
  await a.mouse(busyBtn.x, busyBtn.y);
  const [editing] = await menuItems(a);
  check(editing.label === "Edit" && !editing.disabled && editing.desc === "Nothing changes before you send it", "while the agent works: Edit is there too", editing);
  await a.shot(`${SHOTS}/desktop-busy-menu-dark.png`, { x: 280, y: Math.max(0, busyBtn.y - 120), width: 900, height: 320 });
  await a.mouse(editing.x, editing.y);
  await a.waitFor(`${R}.querySelector('.editing')`, 5000);
  await sleep(300);
  const writing = await tileState(a, SID);
  check(!(await a.eval(`!!document.querySelector('.rewind-dialog')`)) && writing.ta?.replaceAll("`", "").startsWith(MSG1) && writing.focusedTa && writing.msgs.length === 2 && await a.eval(`!!${R}.querySelector('.composer.busy')`), "its words come into the message box; the agent works on and the chat stays whole", writing);
  await a.key("Escape", "Escape", 0, 27);
  await sleep(250);
  check((await a.eval(`__mod('lib/workspace.ts').then(m => m.getDraft(window.__paneFor))`)) === "" && await a.eval(`!${R}.querySelector('.editing')`), "Escape: the message box is as it was");
  const ws = await wsClient("probe");
  const look = await ws.rpc("rewind", { session_id: SID, to_seq: 0, files: true, conversation: true, dry_run: true });
  const refused = await ws.rpc("rewind", { session_id: SID, to_seq: 0, files: true, conversation: true, dry_run: false });
  check(!look.error && refused.error?.code === "busy", "the server says what would go, and refuses to do it with `busy`", { look: look.error, refused: refused.error });
  await a.eval(`__mod('lib/actions.ts').then(m => m.abortSession('${SID}'))`);
  await a.waitFor(`!${R}.querySelector('.composer.busy')`, 6000);
  await sleep(600);

  // A dialog left open while another device starts a turn: it says so and offers Stop; the preview returns after.
  await openDialogFor(a, SID, MSG1);
  await ws.rpc("send", { session_id: SID, content: [{ type: "text", text: "stream something" }], delivery: "auto" });
  await a.waitFor(`document.querySelector('.rewind-dialog .rewind-blocked')`, 5000);
  await sleep(300);
  const blocked = await dialogState(a);
  const dupError = await a.eval(`!!document.querySelector('.rewind-dialog .form-error')`);
  check(/stop it first/.test(blocked.blocked ?? "") && blocked.go.disabled && !dupError, "a turn starting elsewhere blocks the open dialog calmly, with a Stop button", { blocked: blocked.blocked, dupError });
  await a.shot(`${SHOTS}/desktop-dialog-blocked-dark.png`);
  await a.clickText(".rewind-blocked .btn", "Stop");
  await a.waitFor(`!document.querySelector('.rewind-dialog .rewind-blocked')`, 6000);
  await sleep(900);
  const unblocked = await dialogState(a);
  check(!unblocked.go.disabled && unblocked.desc.length === 2, "stopped: the preview is fresh and Rewind works again", unblocked);
  await a.key("Escape", "Escape", 0, 27);
  await sleep(300);
  check(!(await a.eval(`!!document.querySelector('.rewind-dialog')`)), "Escape closes the dialog");

  // ── files only: the conversation stays, the agent gets a note, the composer is untouched ──
  await openChat(a, "ses_8c1f2a9d4e70");
  await openDialogFor(a, "ses_8c1f2a9d4e70", "The session store is still a pile");
  await a.clickText(".rewind-dialog .rewind-opt-title", "Rewind conversation");
  await sleep(150);
  const fo = await dialogState(a);
  check(fo.groups.Restored?.join() === "crates/core/src/store.rs" && fo.commands.length === 1, "an older chat: one file to restore, one command not undone", fo);
  await a.click(".rewind-dialog .rewind-go");
  await a.waitFor(`!document.querySelector('.rewind-dialog')`, 6000);
  await sleep(900);
  await unfold(a, `[data-pane-id=${JSON.stringify(await a.eval("window.__paneFor"))}]`);
  const F1 = await tileState(a, "ses_8c1f2a9d4e70");
  check(F1.msgs.length === 2 && F1.harness.length === 1 && F1.harness[0] === "Files put backcrates/core/src/store.rs", "files only: the conversation stays, and a line in it says which files were put back, not what the agent is told of it", F1.harness);
  check(F1.draft === "" && F1.toasts.some((t) => t === "1 file restored"), "files only: the composer is left alone; the toast says that a file is back", { draft: F1.draft, toasts: F1.toasts });
  await a.shot(`${SHOTS}/desktop-files-only-dark.png`);

  // ── /rewind and the command palette: back to before your last message ──
  await a.eval(`${R}.querySelector('.composer textarea').focus()`);
  await a.type("/rew");
  await sleep(250);
  const slash = await a.eval(`[...${R}.querySelectorAll('.slash-item')].map(e => e.textContent)`);
  check(slash.length === 1 && slash[0].startsWith("/rewind"), "/rewind is in the command list", slash);
  await a.type("ind");
  await a.key("Enter", "Enter", 0, 13);
  await a.waitFor(`document.querySelector('.rewind-dialog .rewind-preview')`, 5000);
  await sleep(300);
  const sd = await dialogState(a);
  check(sd.quote.startsWith("Nice. Also migrate"), "/rewind opens the dialog for your last message", sd.quote);
  await a.key("Escape", "Escape", 0, 27);
  await sleep(300);
  await a.key("k", "KeyK", 2, 75);
  await a.waitFor(`document.activeElement && document.activeElement === document.querySelector('.palette input')`, 3000);
  await a.type("rewind");
  await sleep(300);
  const pal = await a.eval(`[...document.querySelectorAll('.palette .palette-item .palette-label')].map(e => e.textContent)`);
  check(pal.includes("Rewind to before your last message"), "the command palette offers it too", pal);
  await a.key("Escape", "Escape", 0, 27);
  await sleep(300);

  // ── private chats and subagent sessions have no Rewind ──
  const priv = await a.eval(`(async () => { const st = await __mod('lib/store.ts'); const i = await st.api.createSession({ private: true }); st.upsertSession(i); st.setState('sessions', i.id, 'loaded', true); await st.api.send(i.id, [{ type: 'text', text: 'hello private' }], 'auto'); return i.id; })()`);
  await openChat(a, priv);
  await a.waitFor(`!${R}.querySelector('.composer.busy')`, 15000);
  await sleep(300);
  check(!(await a.eval(`!!${R}.querySelector('.msg-user .msg-more')`)), "a private chat offers neither Edit nor a branch");
  const child2 = "ses_c2e8a4f61b37"; // a seeded subagent of "Audit the reconnect logic"
  {
    await openChat(a, child2);
    const own = await a.eval(`(() => { const b = [...${R}.querySelectorAll('.msg-user .msg-more, .msg-authored .msg-more')]; b[0]?.click(); return b.length; })()`);
    check(!own || !(await menuItems(a)).some((m) => m.label === "Edit"), "a helper's own chat offers no Edit", own);
    if (own) await a.key("Escape", "Escape", 0, 27);
  }
  // Asked from the device that made it (another device doesn't even find it).
  const refusedPriv = await a.eval(`__mod('lib/store.ts').then((st) => st.call({ method: 'rewind', params: { session_id: '${priv}', to_seq: 0, files: true, conversation: true, dry_run: true } }).then(() => null, (e) => ({ code: e.code, message: e.message })))`);
  check(refusedPriv?.code === "bad_request", "the server refuses private chats", refusedPriv);
  const hiddenPriv = await ws.rpc("rewind", { session_id: priv, to_seq: 0, files: true, conversation: true, dry_run: true });
  check(hiddenPriv.error?.code === "not_found", "…and to another device it doesn't exist", hiddenPriv.error);

  // ── no file changed: Edit asks nothing and changes nothing; a rewind keeps the chat as it was, one press away ──
  await a.eval(`document.querySelectorAll('.toast .toast-close, .toast [aria-label="Dismiss"]').forEach(b => b.click())`);
  const talk = await a.eval(`(async () => { const st = await __mod('lib/store.ts'), w = await __mod('lib/workspace.ts'); const i = await st.api.createSession({ title: 'Weekend plans' }); st.upsertSession(i); st.setState('sessions', i.id, 'loaded', true); window.__paneFor = w.openSession(i.id, { pane: window.__paneFor || w.workspace.focused() }); await (await __mod('lib/send.ts')).sendMessage(i.id, { content: [{ type: 'text', text: 'What is there to see in Lisbon?' }], files: [], delivery: 'auto' }); return i.id; })()`);
  await a.waitFor(`${msgEl("Lisbon")}`, 6000);
  await a.waitFor(`!${R}.querySelector('.composer.busy') && ${R}.querySelector('.turn-foot')`, 20000);
  await a.eval(`__mod('lib/send.ts').then(m => m.sendMessage('${talk}', { content: [{ type: 'text', text: 'And where would I eat there?' }], files: [], delivery: 'auto' }))`);
  await a.waitFor(`${msgEl("where would I eat")}`, 6000);
  await a.waitFor(`!${R}.querySelector('.composer.busy') && ${R}.querySelectorAll('.turn-foot').length > 1`, 20000);
  await sleep(500);
  const was = await a.eval(`__mod('lib/store.ts').then(m => m.state.sessions['${talk}'].entries.length)`);
  const at = await bubble(a, "where would I eat");
  await hover(a, at.x, at.y);
  const more = await moreBtn(a, "where would I eat");
  await a.mouse(more.x, more.y);
  const edit = (await menuItems(a)).find((m) => m.label === "Edit");
  await a.eval(`window.__sheet = false; new MutationObserver(() => { if (document.querySelector('.rewind-dialog')) window.__sheet = true; }).observe(document.body, { childList: true, subtree: true })`);
  await a.mouse(edit.x, edit.y);
  await a.waitFor(`${R}.querySelector('.editing')`, 6000);
  await sleep(400);
  const E0 = await tileState(a, talk);
  check(E0.ta === "And where would I eat there?" && E0.focusedTa && E0.msgs.length === 2 && E0.count === was && !(await a.eval("window.__sheet")), "Edit without changed files: the words are in the message box at once, with no sheet, and the chat is whole", E0);
  await a.key("Escape", "Escape", 0, 27);
  await openDialogFor(a, talk, "where would I eat");
  await a.click(".rewind-dialog .rewind-go");
  await a.waitFor(`!${msgEl("where would I eat")} && !document.querySelector('.rewind-dialog')`, 6000);
  await sleep(400);
  const E1 = await tileState(a, talk);
  check(E1.ta === "And where would I eat there?" && E1.focusedTa && E1.msgs.length === 1, "rewound: the words are back in the message box", E1);
  check(E1.toasts.includes("The earlier version is in the archive") && (await keptChat(a, "Weekend plans (rewound)"))?.archived && !E1.branch.length, "…what came after is in the archive, and the notice says so in full", { toasts: E1.toasts, branch: E1.branch });
  await a.shot(`${SHOTS}/desktop-edit-undo-dark.png`);
  await a.clickText(".toast .btn", "Open");
  await a.waitFor(`document.querySelector('.pane.focused .msg-user') && [...document.querySelectorAll('.pane.focused .msg-user')].some((m) => m.textContent.includes("where would I eat"))`, 6000);
  await sleep(500);
  const whole = await a.eval(`(async () => { const w = await __mod('lib/workspace.ts'), m = await __mod('lib/store.ts'); const s = w.paneSession(w.workspace.focused()); return { title: s?.info.title, n: s?.entries.length, cut: m.state.sessions['${talk}']?.entries.length }; })()`);
  check(whole.title === "Weekend plans (rewound)" && whole.n === was && whole.cut < was, "Open: the whole chat as it was, in a tile beside it", { whole, was });
  await a.eval(`__mod('lib/workspace.ts').then(m => { m.closePane(m.workspace.focused()); m.focusPane(window.__paneFor); })`);
  await sleep(400);

  // ── a first message with an image: back to an empty chat, text and image in the composer ──
  const img = await a.eval(`(async () => { const st = await __mod('lib/store.ts'); const w = await __mod('lib/workspace.ts'); const i = await st.api.createSession({}); st.upsertSession(i); st.setState('sessions', i.id, 'loaded', true); window.__paneFor = w.openSession(i.id, { pane: window.__paneFor || w.workspace.focused() }); await st.api.send(i.id, [{ type: 'image', mime: 'image/png', data: '${PNG}' }, { type: 'text', text: 'What is in this picture?' }], 'auto'); return i.id; })()`);
  await a.waitFor(`${R}.querySelector('.msg-user .bubble-img')`, 6000);
  await a.waitFor(`!${R}.querySelector('.composer.busy')`, 20000);
  await sleep(500);
  await openDialogFor(a, img, "What is in this picture?");
  const imgD = await a.eval(`document.querySelector('.rewind-quote-att')?.textContent`);
  check(imgD === "1 image", "the quote mentions the image", imgD);
  await a.click(".rewind-dialog .rewind-go");
  await a.waitFor(`!document.querySelector('.rewind-dialog')`, 6000);
  await sleep(900);
  const I1 = await tileState(a, img);
  check(I1.count === 0 && I1.hero && I1.draft === "What is in this picture?" && I1.atts === 1, "the first message: an empty chat again, its text and image back in the composer", I1);
  await a.shot(`${SHOTS}/desktop-image-back-dark.png`);

  // ── long lists fold ("Show all"), and a moved cut point is explained ──
  await openChat(a, SID);
  await a.eval(`(async () => {
    const st = await __mod('lib/store.ts');
    const real = st.api.rewind;
    st.api.rewind = async (id, to, o) => {
      if (!o.dryRun) return real(id, to, o);
      const r = await real(id, to, o);
      const files = Array.from({ length: 9 }, (_, i) => 'apps/tessera/ui/src/components/chat/Part' + (i + 1) + '.tsx');
      return { ...r, to_seq: Math.max(0, to - 1), restored: files, deleted: ['docs/NOTES.md'], not_undone: Array.from({ length: 7 }, (_, i) => 'npm run build --prefix apps/tessera/ui # ' + (i + 1)) };
    };
    window.__restoreRewind = () => (st.api.rewind = real);
  })()`);
  await openDialogFor(a, SID, "stream a long answer please");
  const fold = await dialogState(a);
  check(fold.groups.Restored?.length === 4 && fold.more.some((m) => m === "Show all 9 files") && fold.commands.length === 4 && fold.more.some((m) => m === "Show all 7 commands"), "long lists start folded", fold.more);
  check(/^7 commands /.test(fold.warning), "the warning counts all commands, not just the visible ones", fold.warning);
  check(/a little further/.test(fold.moved ?? ""), "a cut point moved back is explained", fold.moved);
  await a.shot(`${SHOTS}/desktop-dialog-folded-dark.png`);
  await a.clickText(".rewind-dialog .rewind-more", "Show all 9 files");
  await sleep(200);
  const unfolded = await dialogState(a);
  check(unfolded.groups.Restored?.length === 9 && unfolded.more.includes("Show fewer"), "Show all unfolds them", unfolded.more);
  await a.key("Escape", "Escape", 0, 27);
  await a.eval(`window.__restoreRewind()`);
  console.log("errors A", a.errors);
  await a.close();
  ws.close();

  // ── phone: long press → menu → bottom sheet; confirm refills the composer ──
  for (const theme of ["dark", "light"]) {
    await mock("/__mock/reset");
    await mock("/__mock/mosaics/reset");
    const p = await device();
    await p.viewport(375, 812, true, 2);
    await signIn(p, `Phone ${theme}`);
    await p.theme(theme);
    await openChat(p, SID);
    const pt = await bubble(p, MSG2);
    await p.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: pt.x, y: pt.y }] });
    await sleep(650);
    await p.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await sleep(500);
    const menu = await menuItems(p);
    check(menu.map((m) => m.label).join() === "Copy message,Edit,Branch from here", `phone (${theme}): a long press offers Copy, Edit and Branch`, menu);
    await p.shot(`${SHOTS}/phone-longpress-menu-${theme}.png`);
    const item = menu.find((m) => m.label === "Edit");
    await p.tap(item.x, item.y);
    await p.waitFor(`${R}.querySelector('.editing')`, 6000);
    await sleep(300);
    const E = await tileState(p, SID);
    check(E.ta?.startsWith(MSG2) && E.msgs.length === 2, `phone (${theme}): Edit brings its words into the message box, and nothing goes yet`, { ta: E.ta, msgs: E.msgs });
    const x = await p.box(`.pane.focused .editing button`);
    await p.tap(x.cx, x.cy);
    await sleep(300);
    await openDialogFor(p, SID, MSG2);
    const ps = await dialogState(p);
    check(Math.abs(ps.rect.bottom - ps.rect.vh) < 2 && ps.rect.left === 0 && ps.rect.right === ps.rect.vw, `phone (${theme}): the dialog is a bottom sheet`, ps.rect);
    await p.shot(`${SHOTS}/phone-sheet-${theme}.png`);
    await p.eval(`document.querySelector('.rewind-dialog .modal-body').scrollTop = 1e6`);
    await sleep(200);
    await checkCommandsVisible(p, `phone (${theme})`, false);
    await p.shot(`${SHOTS}/phone-sheet-scrolled-${theme}.png`);
    const go = await p.box(".rewind-dialog .rewind-go");
    await p.tap(go.cx, go.cy);
    await p.waitFor(`!document.querySelector('.rewind-dialog')`, 6000);
    await sleep(1000);
    const P1 = await tileState(p, SID);
    check(P1.last === 10 && P1.ta?.startsWith(MSG2), `phone (${theme}): trimmed, and the message is back in the composer`, { last: P1.last, ta: P1.ta });
    await p.shot(`${SHOTS}/phone-after-${theme}.png`);
    // How long an answer thought is known only to the device that saw it: a branch takes that along, up to where it begins.
    const branch = await p.eval(`Promise.all([__mod('lib/store.ts'), __mod('lib/actions.ts')]).then(async ([{ setState, state }, { forkAndOpen }]) => {
      setState('sessions', '${SID}', 'thinkMs', { 2: 4000, 8: 7000, 10: 1000 });
      await forkAndOpen('${SID}', 8);
      const made = Object.values(state.sessions).find(s => s.info.parent_id === '${SID}' && s.info.title.startsWith('Branch of '));
      return made && { last: made.info.last_seq, thought: Object.entries(made.thinkMs).join(' ') };
    })`);
    check(branch?.last === 8 && branch.thought === "2,4000 8,7000", `phone (${theme}): a branch still says how long its answers thought`, branch);
    console.log(`errors phone ${theme}`, p.errors);
    await p.close();
  }

  // The preview fits at first on larger screens and scrolls clear of the footer on phones.
  for (const [w, h, touch, dpr] of [
    [344, 882, true, 2.625], [412, 915, true, 2.625],
    [673, 841, true, 2], [750, 832, true, 2.625], [1316, 822, true, 2.25],
    [1536, 816, false, 1.25], [1440, 900, false, 1],
  ]) {
    for (const theme of ["dark", "light"]) {
      await mock("/__mock/reset");
      const p = await device();
      await p.viewport(w, h, touch, dpr);
      await signIn(p, `Sheet ${w}`);
      await p.theme(theme);
      await openChat(p, SID);
      await openDialogFor(p, SID, MSG2);
      const s = await dialogState(p);
      const label = `${w}×${h} (${theme})`;
      if (w < 640) {
        await p.shot(`${SHOTS}/sheet-${w}x${h}-${theme}-open.png`);
        await p.eval(`document.querySelector('.rewind-body').scrollTop = 1e6`);
      } else {
        const centred = s.rect.bottom < s.rect.vh - 8 && s.rect.left > 8 && Math.abs(s.rect.left - (s.rect.vw - s.rect.right)) < 2;
        check(centred, `${label}: a centred sheet`, s.rect);
      }
      await checkCommandsVisible(p, label, w >= 640);
      await p.shot(`${SHOTS}/sheet-${w}x${h}-${theme}.png`);
      console.log(`errors ${w} ${theme}`, p.errors);
      await p.close();
    }
  }
  await offlineRewindCases();
  finish();
});
