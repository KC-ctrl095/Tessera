import { check, device, finish, mock, run, signIn, sleep } from './cdp.mjs';

run(async () => {
  for (const [name,width,height,mobile] of [['desktop',1440,900,false],['phone',412,915,true],['cover',344,882,true],['fold',841,701,true]]) for (const theme of ['dark','light']) {
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    const p = await device();
    await p.viewport(width,height,mobile);
    await signIn(p,'Picture catch up');
    await p.theme(theme);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><!--'+ 'picture '.repeat(5000) +'--><rect width="120" height="80" fill="blue"/></svg>';
    const board = await mock('/__mock/board', {session_id:'ses_7d3a91e5c4b2',title:'A picture',content:{type:'image',mime:'image/svg+xml',data:Buffer.from(svg).toString('base64')},place:'none',ask:false});
    await sleep(150);
    const hidden = await p.eval(`__mod('lib/store.ts').then(async s => {
      const b = s.state.boards[${JSON.stringify(board.id)}];
      const list = await s.api.listBoards();
      return {ref:b?.content_ref,bytes:b?.content.data.length,list:list.find(b=>b.id===${JSON.stringify(board.id)})?.content_ref};
    })`);
    check(hidden.ref && hidden.bytes === 0 && hidden.list, name+' '+theme+' unseen picture events and lists contain only a reference',hidden);
    await p.eval(`__mod('lib/workspace.ts').then(w=>w.openBoard(${JSON.stringify(board.id)},{pane:w.workspace.focused()}))`);
    await p.waitFor(`window.__mod && __mod('lib/store.ts').then(s=>s.state.boards[${JSON.stringify(board.id)}]?.content.data.length>32768)`);
    const body = await p.eval(`__mod('lib/store.ts').then(async s => {
      const b = JSON.parse(JSON.stringify(s.state.boards[${JSON.stringify(board.id)}]));
      s.applyEvent({type:'board_updated',board:{...b,content_ref:true,content:{...b.content,data:''}}});
      await Promise.all([s.ensureBoardContent(b.id),s.ensureBoardContent(b.id)]);
      return {ref:!!s.state.boards[b.id].content_ref,bytes:s.state.boards[b.id].content.data.length};
    })`);
    check(!body.ref && body.bytes === board.content.data.length,name+' '+theme+' visible picture fetches its body and duplicate references retain it',body);
    check(p.errors.length === 0,name+' '+theme+' picture recovery has no page errors',p.errors);
    await p.close();
  }
  finish();
});
