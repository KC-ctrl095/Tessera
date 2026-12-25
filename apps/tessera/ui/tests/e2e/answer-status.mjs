// The `status` answer block: panels on the text edges, rows aligned inside them, states, the count for a plan, invalid data stays code.
import {SHOTS,check,device,finish,mock,run,signIn,sleep,wsClient} from './cdp.mjs';
import path from 'node:path';
const block=(type,obj)=>'```'+type+'\n'+JSON.stringify(obj)+'\n```';
const reply=['The garden is healthy except the hedge, which is **nine days dry**. Fix that one and you are covered.',
block('status',{title:'Garden health',items:[
 {label:'Morning watering',state:'done',value:'06:10 today',detail:'40 l, measured at every valve'},
 {label:'Weekly bed soaking',state:'done',value:'Sunday'},
 {label:'Garden hedge',state:'warn',value:'9 days dry',detail:'The pump stopped when the filter at the tap got full.'},
 {label:'Leakage test',state:'bad',value:'Never run',detail:'No one has looked for leaks since the hoses came.'},
 {label:'Rain tank',state:'done',value:'60% full'}]}),
'### What I would do next',
block('status',{title:'Fix plan',items:[
 {label:'Clean the intake filter',state:'done'},
 {label:'Soak the dry hedges',state:'active',detail:'About 20 minutes for 380 l.'},
 {label:'Test one hose for leaks with a gauge',state:'todo'},
 {label:'Schedule a monthly leakage test',state:'todo'},
 {label:'Alert on a bed dry for over 2 days',state:'skip',detail:'Already covered by the garden check.'}],note:'Nothing here waters a bed that is still wet.'}),
'Not valid, so it stays code:',block('status',{items:[{label:'x',state:'purple'}]})].join('\n\n');
run(async()=>{for(const [name,w,h,touch,dpr] of [['desktop',1440,900,false,1],['phone',412,915,true,2.625],['cover',344,882,true,2.625]]){
 await mock('/__mock/reset');await mock('/__mock/mosaics/reset');const p=await device();await p.viewport(w,h,touch,dpr);await signIn(p,'Status');const c=await wsClient('Status');const r=await c.rpc('mock_session',{title:'Garden check',entries:[{kind:'user',text:'Is my garden OK?'},{kind:'assistant',text:reply}]});await p.eval(`__mod('lib/workspace.ts').then(m=>m.openSession('${r.result.id}',{pane:m.workspace.focused()}))`);await p.waitFor(`document.querySelectorAll('.answer-status-list').length===2`,15000);await p.eval('document.fonts.ready.then(()=>true)');await sleep(600);
 for(const theme of ['dark','light']){await p.theme(theme);await sleep(300);await p.eval(`(()=>{const t=document.querySelector('.pane.focused .transcript');t.scrollTop=0})()`);await sleep(250);await p.shot(path.join(SHOTS,name+'-'+theme+'.png'));
  const g=await p.eval(`(()=>{const a=document.querySelector('.md-answer');const b=a.querySelector('p').getBoundingClientRect();const q=s=>[...a.querySelectorAll(s)];const r=e=>e.getBoundingClientRect();
   const lists=q('.answer-status-list'),panels=q('.answer-status');
   return {left:panels.map(e=>Math.abs(r(e).left-b.left)),right:panels.map(e=>Math.abs(r(e).right-b.right)),glyph:q('.answer-status-glyph').map(e=>Math.abs(r(e).left-r(e.closest('ul')).left)),
   inset:lists.map(e=>[r(e).left-b.left,b.right-r(e).right]),open:panels.filter(e=>e.querySelector('.figure-open')).length,
   rows:q('.answer-status-list > li').length,codes:q('pre').length,count:q('.answer-chart-title span').map(e=>e.textContent),fits:document.documentElement.scrollWidth<=innerWidth}})()`);
  console.log(name,theme,JSON.stringify(g));
  check(g.fits&&g.open===2&&g.glyph.length===10&&g.inset.every(([l,r])=>l>=12&&l<=20&&Math.abs(l-r)<=.5)&&[...g.left,...g.right,...g.glyph].every(v=>v<=.5),name+' '+theme+' both figures share the text edges, each glyph lines up inside the inset',g);
  check(g.rows===10&&g.codes===1&&g.count.join()==='2 of 5',name+' '+theme+' rows drawn, an unknown state stays code, the count shows only for a plan',g);}
 c.close();await p.close();}finish()});
