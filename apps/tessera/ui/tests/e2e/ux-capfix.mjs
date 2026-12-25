import { SHOTS, check, choose, device, finish, mock, openMore, run, signIn, sleep, wsClient } from './cdp.mjs';

const q = JSON.stringify;
const el = selector => `document.querySelector(${q(selector)})`;
const pane = '.pane.focused';
const stop = `${pane} .send-btn.stop`;
const dialog = '[role="dialog"][aria-label="Stop everything?"]';
const editor = '.job-editor-view';
const queue = `${pane} .qcard`;
const frame = p => p.eval('document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))');
const scroll = (p, selector) => p.eval(`${el(selector)}.scrollIntoView({block:'center',behavior:'instant'})`);

// Check hit testing, not artwork or just the layout box. The opposing points
// must both belong to this control, not the next control or an overlay.
function hit44(selectors) {
  return selectors.flatMap(selector => {
    const nodes = [...document.querySelectorAll(selector)];
    if (!nodes.length) return [selector + ' missing'];
    return nodes.flatMap(node => {
      // The fold label and row have staggered invisible tap areas.
      const b = node.getBoundingClientRect(), label = node.querySelector('.agents-label')?.getBoundingClientRect();
      const x = label ? label.x + label.width / 2 : b.x + b.width / 2, y = label ? b.y + 22 : b.y + b.height / 2;
      const missed = [[0,0],[-21.5,0],[21.5,0],[0,-21.5],[0,21.5]].flatMap(([dx,dy]) => {
        const hit = document.elementFromPoint(x+dx,y+dy);
        return node.contains(hit) ? [] : [[dx,dy,hit?.tagName,hit?.getAttribute('class')]];
      });
      return missed.length ? [{selector, label:node.ariaLabel, width:b.width, height:b.height, missed}] : [];
    });
  });
}
const targets = async (p, tag, selectors) => {
  await p.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:1,y:1});
  await frame(p);
  const missing = await p.eval(`(${hit44})(${q(selectors)})`);
  check(!missing.length, `${tag}: 44 px targets`, missing);
};

async function scenario(w, h, touch, theme) {
  const tag = `${w} ${theme}`;
  await mock('/__mock/reset');
  await mock('/__mock/mosaics/reset');
  const p = await device(), c = await wsClient(`Capture fixes ${tag}`);
  const rpc = async (method, params) => {
    const r = await c.rpc(method, params);
    if (r.error) throw Error(`${method}: ${q(r.error)}`);
    return r.result;
  };
  const ui = code => p.eval(`__mod('lib/ui.ts').then(m => m.${code})`);
  const open = (id, split = false) => p.eval(`__mod('lib/workspace.ts').then(m => m.openSession(${q(id)}, ${split ? '{ beside: true }' : '{ pane: m.workspace.focused() }'}))`);
  try {
    await p.viewport(w,h,touch,touch ? 2.625 : 1);
    await signIn(p, `Capture fixes ${tag}`);
    await p.theme(theme);
    if (w === 750) {
      const first = await rpc('mock_session',{title:'Other tile',entries:[{kind:'user',text:'Hello'},{kind:'assistant',text:'Hi'}]});
      await open(first.id);
    }
    const helper = await mock('/__mock/helper-display?mode=bridge');
    await open(helper.id,w === 750);
    if (w === 750) await p.waitFor(`document.querySelectorAll('.pane').length===2 && ${el('.dual-handle')}?.getBoundingClientRect().height > 0`);
    await p.waitFor(el(`${pane} .agents-head`));
    await p.click(`${pane} .agents-head`);
    const rows = `${pane} .agents-rows .helper-row`;
    await p.waitFor(el(`${rows}[data-status=waiting]`));
    await sleep(300);
    const names = `Array.from(document.querySelectorAll('${rows} .agent-name'))`;
    check(await p.eval(`${names}.length === 2 && ${names}.every(n => n.clientWidth >= n.scrollWidth && n.textContent.endsWith('helper'))`), `${tag}: both helper names fit`);
    check(await p.eval(`Math.abs(${names}[1].getBoundingClientRect().y - ${names}[0].getBoundingClientRect().y - 32) < 1`), `${tag}: 32px helper pitch`);
    await targets(p, `${tag} helper strip`, [`${pane} .agents-head`, `${rows} .bot-row-open`, `${rows} button[aria-label^="Stop"]`]);
    check(await p.eval(`${el(stop)}.dataset.tip === 'Stop the agent'`), `${tag}: Stop has a short tip`);
    await p.click(stop);
    await p.waitFor(el(dialog));
    await sleep(300);
    const body = await p.eval(`${el(dialog+' .dialog-text')}.textContent`);
    check(body === 'This also stops 2 helpers in this chat.', `${tag}: Stop names just the two active helpers`, body);
    // (For a mouse they are as high as every other button: 32 px.)
    await targets(p, `${tag} Stop dialog`, [dialog+' .modal-close', ...(touch ? [dialog+' .btn-danger', dialog+' .btn-primary'] : [])]);
    await p.click(dialog+' .btn-primary');
    const still = await rpc('get_session',{session_id:helper.id});
    check(still.info.status === 'running' && still.children[0]?.status === 'running', `${tag}: Keep working sends no stop`);
    await rpc('update_session',{session_id:helper.children[1],archived:true});
    await p.waitFor(`${el(`${pane} .agents-sum`)}?.textContent === '1 working' && ${el(`${pane} .subagents`)}?.textContent.includes('Archived')`);
    const said = await p.eval(`(() => { const p = ${el(pane)}, group = p.querySelector('.tool-helpers .step-words');
      return { counts: p.querySelectorAll('.agents-sum').length, rows: p.querySelectorAll('.helper-row').length, says: group?.textContent.trim() ?? null, fits: !!group && group.scrollWidth <= group.clientWidth, head: p.querySelector('.tool-helpers')?.innerText ?? null };
    })()`);
    check(said.counts === 1 && said.rows === 1 && said.says === 'Started 2 helpers' && said.fits, `${tag}: one live count and a separate historical total`, said);
    // The opened bar lies over what stood under it: none of the text moved for it, and it is all there further up.
    const [x, y] = await p.eval(`(() => { const r = ${el(`${pane} .transcript`)}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    await p.send('Input.dispatchMouseEvent', { type:'mouseWheel', x, y, deltaX:0, deltaY:-600 });
    await sleep(500);
    await targets(p, `${tag} helper history`, [`${pane} .tool-helpers .tool-head`, `${pane} .subagents .subagent-actions button`]);

    if (w !== 750) {
      const independent = await rpc('mock_session',{title:'Independent work'});
      await open(independent.id);
      const send = () => rpc('send',{session_id:independent.id,content:[{type:'text',text:'Delegate two research tasks in the background.'}]});
      const ongoing = el(`${pane} .agents-bar`);
      // What Stop is for: the turn ("Stop"), then what goes on after it, by name. No message says so over the page.
      const says = `(${el(stop)}?.ariaLabel ?? '')`, toast = `!!document.querySelector('.toast')`;
      await send();
      await p.waitFor(`${ongoing} && ${says} === 'Stop'`);
      await p.click(stop);
      await p.waitFor(`${says} === 'Stop 2 helpers'`);
      check(await p.eval(`${ongoing} && !${el(dialog)} && !${toast} && ${el(stop)}.dataset.tip === 'Stop 2 helpers'`), `${tag}: once the turn is stopped, Stop stays for the helpers that go on and says so`);
      await frame(p);
      await p.shot(`${SHOTS}/stop-remaining-${w}-${theme}.png`);
      const kids = async () => (await rpc('get_session',{session_id:independent.id})).children;
      await p.click(stop);
      await sleep(300);
      check((await kids()).every(c => c.status === 'running'), `${tag}: a second press for the turn doesn't reach them`);
      await sleep(900);
      await p.click(stop);
      await p.waitFor(`!${ongoing} && !${el(stop)}`);
      const stopped = await kids();
      check(stopped.length === 2 && stopped.every(c => c.status === 'interrupted'), `${tag}: pressed for them it ends the two helpers`, stopped);
      await rpc('mock_composer',{ hold_step:independent.id });
      await p.waitFor(`${says} === 'Stop'`);
      await p.click(stop);
      await p.waitFor(`!${el(stop)}`);
      await sleep(400);
      check(!await p.eval(`${toast} || !!${el(dialog)}`), `${tag}: a successful Stop with nothing left stays quiet`);

      const commands = await rpc('mock_session', {title: 'Background commands'});
      await open(commands.id);
      const backgroundJobs = count => rpc('mock_background_jobs', { session_id: commands.id, count });
      for (const end of ['command finishes', 'Stop']) {
        await backgroundJobs(1);
        await rpc('mock_composer', {hold_step: commands.id});
        await p.waitFor(`${says} === 'Stop'`);
        await p.click(stop);
        await p.waitFor(`${says} === 'Stop 1 command'`);
        check(await p.eval(`!${ongoing} && !${el(dialog)} && !${toast}`), `${tag}: after the turn Stop is for the command that goes on, with no helpers`);
        const running = await rpc('get_session', {session_id: commands.id});
        check(running.info.background_jobs === 1, `${tag}: turn Stop leaves the command running`);
        if (end === 'command finishes') await backgroundJobs(0);
        else { await sleep(1000); await p.click(stop); }
        await p.waitFor(`!${el(stop)}`, 2000);
        const finished = await rpc('get_session', {session_id: commands.id});
        check(finished.info.background_jobs === undefined, `${tag}: ${end} clears the count, and Stop goes`);
      }
    }

    const wall = (phase, params={}) => rpc('mock_live_wall',{phase,...params});
    const live = await wall('seed',{id:'ses_capfix',steps:4,history:3});
    await open(live.id);
    await p.waitFor(el(stop));
    await rpc('send',{session_id:live.id,delivery:'follow_up',content:[{type:'text',text:'Please compare the label proof with the room notes.'}],attachments:[
      {name:'room-notes.txt',mime:'text/plain',data:'Um9vbSBub3Rlcw=='},
    ]});
    const send = `${queue} [aria-label="Send now"]`;
    await p.waitFor(el(send));
    await sleep(300);
    const preview = await p.eval(`(() => {
      const card = ${el(queue)}, text = card.querySelector('.qtext'), send = ${el(send)}, range = document.createRange();
      const preview = text.lastChild;
      range.setStart(preview,0); range.setEnd(preview,'Please compare the'.length); // One line: more fits on wider tiles.
      const inside = [...range.getClientRects()].every(r => r.bottom <= text.getBoundingClientRect().bottom + 1 && r.right <= text.getBoundingClientRect().right + 1);
      return {inside, iconOnly: !send.innerText.trim() && !!send.querySelector('svg')?.getBoundingClientRect().width, wide: text.clientWidth > 120, over: card.scrollWidth > card.clientWidth,
        tags: [card.closest('.qcards').previousElementSibling.innerText, card.querySelector('.qatt').ariaLabel]};
    })()`);
    check(preview.inside && preview.wide && !preview.over && preview.iconOnly && preview.tags.join() === 'After this turn,1 attachment', `${tag}: queue has a useful preview, visible send icon and named tags`, preview);
    await targets(p, `${tag} queue card`, [`${queue} .qacts > button`]);
    await p.click(`${queue} [aria-label="Edit"]`);
    await p.waitFor(el(`${queue}.editing .file-chip`));
    await frame(p);
    await targets(p, `${tag} queue editor`, [`${queue}.editing .qinput`, `${queue}.editing .qbtn:not(:disabled)`]);
    await p.key('Escape','Escape',0,27);
    await rpc('dequeue',{session_id:live.id,index:0});
    await wall('finish');
    await rpc('mock_stream_delta',{session_id:live.id,prompt:'Walk me through the parts.',text:Array.from({length:36},(_,i)=>`Part ${i+1}. Check the optional upgrades separately. `.repeat(4)+'\n\n').join('')});
    await p.waitFor(`${el(`${pane} .md.streaming`)}?.textContent.includes('Part 36.')`);
    await sleep(300);
    const box = await p.box(`${pane} .transcript`);
    await p.send('Input.dispatchMouseEvent',{type:'mouseWheel',x:box.cx,y:box.cy,deltaX:0,deltaY:-650});
    // While text streams the way back is the arrow over it ("Live" in the status line while it works).
    const jump = `${pane} :is(.activity-jump, .jump-latest)`;
    await p.waitFor(el(jump));
    await sleep(300);
    await targets(p, `${tag} Jump to live`, [jump]);
    await p.click(jump);
    await p.waitFor(`!${el(jump)}`);
    await rpc('mock_stream_delta',{session_id:live.id,finish:true});

    for (const fast of [false,true]) await mock('/__mock/usage-row',{ts:Date.now()-60000,provider:'openai-codex',model:'gpt-6.2-astra',input:500000,output:50000,fast});
    await ui("openSettings('usage')");
    await p.waitFor(el('.usage-model-fast'));
    await p.eval(`${el('.usage-model-fast')}.closest('tr').scrollIntoView({block:'center',behavior:'instant'})`);
    await sleep(300);
    if (w <= 800) {
      const fastRow = `${el('.usage-model-fast')}.closest('tr')`;
      const low = await p.eval(`[[...${fastRow}.cells].slice(4,6).map(c=>c.offsetHeight), ${fastRow}.offsetHeight]`);
      check(!low[0].some(Boolean) && low[1] <= 62, `${tag}: compact model summary keeps cache folded`, low);
      await p.eval(`${fastRow}.querySelector('summary').click()`);
    }
    const usage = await p.eval(`(() => {
      const fast = ${el('.usage-model-fast')}, row = fast.closest('tr'), wrap = row.closest('.usage-model-scroll');
      const visible = node => { const r = node.getBoundingClientRect(); return r.height > 1 && node.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)); };
      const headings = [...row.closest('table').tHead.rows[0].cells];
      const rate = row.querySelector('.usage-model-rate'), name = row.querySelector('.usage-model-name');
      const cache = [...row.cells].filter(c => c.dataset.label?.startsWith('Cache'));
      return { fit: wrap.scrollWidth <= wrap.clientWidth + 1, numbers: [...row.cells].slice(1).every(visible),
        missed: [...row.cells].slice(1).filter(c => !visible(c)).map(c => { const b = c.getBoundingClientRect(); return [c.dataset.label,b.x,b.y,b.width,b.height,document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)?.outerHTML.slice(0,90)]; }),
        // Below the name; the two can meet at the same fractional pixel (a 0.0001 px overlap with real fonts).
        rateBelow: rate.getBoundingClientRect().top >= name.getBoundingClientRect().bottom - 0.5,
        rateTop: rate.getBoundingClientRect().top, nameBottom: name.getBoundingClientRect().bottom,
        providerFits: row.querySelector('.usage-model-provider').getBoundingClientRect().height <= 16,
        wide: headings.every(visible) && getComputedStyle(headings[0]).position === 'sticky' && wrap.closest('.settings-body').scrollTop > 0 && wrap.scrollHeight <= wrap.clientHeight + 1,
        compact: cache.length === 2 && cache.every(c => getComputedStyle(c,'::before').overflowWrap === 'normal' && getComputedStyle(c,'::before').content.includes(c.dataset.label)) };
    })()`);
    check(usage.fit && usage.numbers && usage.rateBelow && usage.providerFits && (w > 800 ? usage.wide : usage.compact), `${tag}: Usage shows numbers with their headings and readable model info`, usage);
    await ui('setSettingsTab(null)');

    const job = await rpc('save_job',{job:{id:'',name:'Inbox alert',schedule:'*/5 * * * *',prompt:'Run `./check-inbox` and notify if it prints something.',cwd:'/home/demo/projects',enabled:true,permission:'default'}});
    await ui(`openJobEditor(${q({...job,model:undefined})})`);
    await openMore(p);
    await p.waitFor(`${el(editor)}?.textContent.includes('Review command')`);
    await p.clickText(editor+' button','Review command');
    await choose(p,'When it prints something','Start a chat with it');
    await p.waitFor(`${el(editor)}?.textContent.includes('Thinking')`);
    const model = await p.eval(`(() => {
      const b = document.querySelector('${editor} .model-pick'), t = b.querySelector('.pick-text');
      b.scrollIntoView({block:'center',behavior:'instant'});
      return { words:t.textContent.trim(), note:b.querySelector('.pick-note')?.textContent, fits:t.scrollWidth <= t.clientWidth + 1, cost:${el(editor)}.textContent.includes('uses a model only with output') };
    })()`);
    check(/ · Thinking: /.test(model.words) && model.note === 'Default' && model.fits && model.cost, `${tag}: the task's model fits, says that it is the default, and the cost line does not guess it`, model);
    await scroll(p, '#task-limits');
    await frame(p);
    const foot = await p.eval(`(() => { const f = document.querySelector('${editor} .form-foot').getBoundingClientRect(), b = document.querySelector('${editor} .form-body'); return { scrolled: b.scrollTop > 0, below: f.top >= b.getBoundingClientRect().bottom - 1, seen: f.bottom <= innerHeight + 1 }; })()`);
    check(foot.scrolled && foot.below && foot.seen, `${tag}: Cancel and Save stay in view under the scrolled form`, foot);
    if (w <= 700) await targets(p, `${tag} task footer`, [editor+' .form-foot-line > button']);
    check(!p.errors.length, `${tag}: no browser exceptions`, p.errors);
  } finally { c.close(); await p.close(); }
}

run(async () => {
  for (const [w,h,touch] of [[344,882,true],[412,915,true],[750,832,true],[1440,900,false]]) {
    for (const theme of ['dark','light']) await scenario(w,h,touch,theme);
  }
  finish();
});
