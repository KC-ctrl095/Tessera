const round = n => Number.isFinite(n) ? Math.round(n*10)/10 : null;
export const quantile = (xs, q) => [...xs].sort((a,b)=>a-b)[Math.round((xs.length-1)*q)];
const shown = d => d.scroll - d.shift;
const article = 0x5a9ba1;

export function metrics({raw, windows, stills, profile, scrollTraffic}) {
  const touch = profile[3];
  const inputs = (phase,type) => raw.inputs.filter(i=>i.phase===phase && i.type===type);
  const ds = raw.draws.filter(d=>d.marker===article);
  const during = (phase,marker=article) => raw.draws.filter(d=>d.phase===phase && d.marker===marker);
  const first = (start,phase) => {
    const base = ds.findLast(d=>d.t<start);
    return base && during(phase).find(d=>d.t>=start && Math.abs(shown(d)-shown(base))>=1)?.t-start;
  };
  const moves = inputs('steady',touch?'pointermove':'wheel');
  const start = moves[0]?.t, end = touch ? inputs('steady','pointerup')[0]?.t : moves.at(-1)?.t;
  const base = ds.findLast(d=>d.t<start), y0 = inputs('steady','pointerdown')[0]?.y;
  // Weight by wall time, not the number of delivered input events. Keep the last
  // known finger position during gaps; do not invent motion between CDP events.
  const spans = [];
  // Kept for comparisons with v1 result files (event-weighted, not time-weighted).
  const trails = !touch || !base ? [] : moves.map(i=>Math.max(0,y0-i.y-(shown(ds.findLast(d=>d.t<=i.t))-shown(base))));
  if (touch && base && end > start && Number.isFinite(y0)) {
    const events = [...moves, ...during('steady').filter(d=>d.t>=start && d.t<=end), {t:end}].sort((a,b)=>a.t-b.t);
    let t=start, y=y0, content=shown(base);
    for (const e of events) {
      if (e.t>t) spans.push({ms:e.t-t, px:Math.max(0,y0-y-(content-shown(base)))});
      if (e.type==='pointermove') y=e.y;
      if (e.id!=null) content=shown(e);
      t=e.t;
    }
  }
  spans.sort((a,b)=>a.px-b.px);
  const trail = q => { let ms=0; return spans.find(s=>(ms+=s.ms)>=(end-start)*q)?.px; };
  const distinct = raw.draws.filter((d,i)=>d.id!==raw.draws[i-1]?.id);
  const pics = distinct.filter(d=>d.marker===article && d.t>=start && d.t<=end);
  const clock = distinct.filter(d=>d.phase==='clock' && d.marker===article+16);
  const wheel = inputs('wheel','wheel');
  const after = during('wheel').filter(d=>d.t>=wheel.at(-1)?.t);
  const still = after.find(d=>stills.includes(d.frame) && d.scroll===after.at(-1).scroll);
  const flick = (phase) => {
    const release = inputs(phase,'pointerup')[0]?.t;
    let previous = ds.findLast(d=>d.t<=release), last = release, jump = 0, modelJump = 0;
    const draws = during(phase);
    for (const d of draws.filter(d=>d.t>release)) {
      if (!previous) { previous = d; continue; }
      const difference = Math.abs(shown(d)-shown(previous));
      if (difference >= 1) last = d.t;
      jump = Math.max(jump,difference);
      if (Number.isFinite(d.scrollY) && Number.isFinite(previous.scrollY)) {
        modelJump = Math.max(modelJump, Math.abs((d.scrollY-d.shift)-(previous.scrollY-previous.shift)));
      }
      previous = d;
    }
    const steps = raw.steps?.filter(s=>s.phase===phase && s.type==='scroll_step');
    const step = steps?.at(-1), final = draws.at(-1);
    const confirmed = step && draws.find(d=>d.t>=step.t && Math.abs(d.scroll-step.position)<=2);
    return {tail:last-release, jump:touch ? jump : null, modelJump: modelJump || null,
      error:touch && final && Math.abs(final.shift), steps:touch && steps?.length,
      stepError:step && Math.abs(final?.scroll-step.position), finalPicture:confirmed?.t-step?.t};
  };
  const quick = flick('flick'), owned = flick('followed-flick');
  const keyed = raw.draws.filter(d=>d.phase==='keys' && (d.marker & ~8)===article);
  const keyTimes = inputs('keys','keydown').map((e,i)=>keyed.find(d=>d.keys===i+1 && d.t>=e.t)?.t-e.t).filter(Number.isFinite);
  const tap = inputs('tap','pointerup')[0]?.t;
  const c = windows.clock, {from,to}=scrollTraffic;
  const result = {
    first_ms:first(start,'steady'), wheel_first_ms:first(wheel[0]?.t,'wheel'),
    trail_p50_px:quantile(trails,.5),trail_p90_px:quantile(trails,.9),trail_max_px:Math.max(...trails),
    trail_time_p50_px:trail(.5),trail_time_p90_px:trail(.9),trail_time_max_px:spans.at(-1)?.px,
    steady_events:moves.length,steady_max_gap_ms:moves.length>1?Math.max(...moves.slice(1).map((m,i)=>m.t-moves[i].t)):null,
    flick_after_ms:quick.tail, flick_jump_px:quick.jump, flick_rest_error_px:quick.error,
    flick_model_jump_px:quick.modelJump, flick_steps:quick.steps, flick_end_error_px:quick.stepError,
    owned_after_ms:owned.tail, owned_rest_error_px:owned.error, owned_model_jump_px:owned.modelJump,
    owned_end_error_px:owned.stepError, owned_final_picture_ms:owned.finalPicture,
    owned_jump_px:owned.steps ? owned.jump : null, owned_steps:owned.steps,
    scroll_fps:1000*pics.length/(end-start),scroll_age_p50_ms:quantile(pics.map(d=>d.age),.5),scroll_age_p90_ms:quantile(pics.map(d=>d.age),.9),
    clock_fps:1000*clock.length/(c.end-c.start),clock_age_p50_ms:quantile(clock.map(d=>d.age),.5),clock_age_p90_ms:quantile(clock.map(d=>d.age),.9),
    video_pictures:distinct.some(d=>typeof d.video==='boolean') ? distinct.filter(d=>d.video).length : null,
    keys_observed:keyTimes.length, key_ms:quantile(keyTimes,.5),tap_ms:during('tap',article+8)[0]?.t-tap,
    // Last scroll paint on the host to capture drawn (the bar does not change at rest).
    sharp_ms:still?.age,sharp_after_wheel_ms:still?.t-wheel.at(-1)?.t,sharp_w:still?.w,sharp_h:still?.h,
    scroll_down_Bps:1000*(to.down-from.down)/(to.t-from.t),scroll_up_Bps:1000*(to.up-from.up)/(to.t-from.t),
    clock_down_Bps:1000*c.down/c.ms,clock_up_Bps:1000*c.up/c.ms,
    scroll_B_per_picture:(to.down-from.down)/pics.length,clock_B_per_picture:c.down/clock.length,
  };
  for (const [phase,marker] of [['app',article+1],['map',article+2]]) {
    const frames=during(phase,marker), lastInput=inputs(phase,touch?'pointerup':'wheel').at(-1)?.t;
    // A fixed header or marker should not translate with the whole bitmap.
    const wrong=frames.filter(d=>Math.abs(d.shift)>=1).at(-1);
    result[phase+'_wrong_px']=Math.max(...frames.map(d=>Math.abs(d.shift)));
    result[phase+'_rest_ms']=wrong ? Math.max(0,frames.find(d=>d.t>wrong.t)?.t-lastInput) : 0;
    const firstMove=inputs(phase,touch?'pointermove':'wheel')[0]?.t;
    result[phase+'_rest_from_start_ms']=wrong ? frames.find(d=>d.t>wrong.t)?.t-firstMove : 0;
    result[phase+'_actual_px']=Math.max(...frames.map(d=>d.scroll));
  }
  const bar = raw.bars?.filter(b=>Math.abs(b.shift)>=4);
  if (bar?.length) {
    result.bar_shifted_draws = bar.length;
    result.bar_pinned_draws = bar.filter(b=>b.top != null && b.top>=53 && b.top<=55 && b.bottom>=64 && b.bottom<=66).length;
  }
  return {...Object.fromEntries(Object.entries(result).map(([k,v])=>[k,round(v)])),mimes:[...new Set(raw.arrivals.map(f=>f.mime))].sort().join(',')};
}
