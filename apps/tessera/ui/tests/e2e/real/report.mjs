import fs from 'node:fs';
import path from 'node:path';
import { metrics } from './metrics.mjs';
const median = xs => {
  const ns = xs.filter(Number.isFinite).sort((a,b)=>a-b), n = ns.length;
  return n ? Math.round(5 * (ns[(n-1)>>1]+ns[n>>1]))/10 : null;
};
const load = f => JSON.parse(fs.readFileSync(f));
const [dir, before, after] = process.argv.slice(2);
if (dir === '--compare') {
  const a = load(before), b = load(after);
  for (const [name, row] of Object.entries(a.medians)) {
    const next = b.medians[name]; if (!next) continue;
    console.log(name); console.table(Object.fromEntries(Object.entries(row).map(([k,v])=>[k,{before:v,after:next[k],change:Number.isFinite(v)&&Number.isFinite(next[k]) ? +(next[k]-v).toFixed(1) : null}])));
  }
} else {
  const trials = fs.readdirSync(dir).filter(f=>/-\d+\.json$/.test(f)).map(f=>{
    const t = load(path.join(dir,f)); return {scenario:t.scenario,trial:t.trial,profile:t.profile,seconds:t.seconds,tile:t.tile,device:t.device,clock:t.clock,metrics:metrics(t)};
  });
  const medians = {};
  for (const name of new Set(trials.map(t=>t.scenario))) {
    const rows=trials.filter(t=>t.scenario===name).map(t=>t.metrics);
    medians[name]=Object.fromEntries(Object.keys(rows[0]).map(k=>[k,k==='mimes' ? [...new Set(rows.flatMap(r=>r[k].split(',')))].sort().join(',') : median(rows.map(r=>r[k]))]));
  }
  for(const keys of [ ['owned_steps','owned_jump_px','owned_end_error_px','owned_final_picture_ms'], ['first_ms','wheel_first_ms','trail_time_p50_px','trail_time_p90_px','trail_time_max_px','flick_after_ms','flick_jump_px'], ['scroll_fps','scroll_age_p50_ms','scroll_age_p90_ms','clock_fps','clock_age_p50_ms','clock_age_p90_ms','key_ms','tap_ms'], ['sharp_ms','sharp_after_wheel_ms','sharp_w','sharp_h','map_wrong_px','map_rest_ms','app_wrong_px','app_rest_ms'], ['scroll_down_Bps','scroll_up_Bps','clock_down_Bps','clock_up_Bps','mimes'] ]) {
    console.table(Object.fromEntries(Object.entries(medians).map(([k,v])=>[k,Object.fromEntries(keys.map(col=>[col,v[col]]))])));
  }
  fs.writeFileSync(path.join(dir,'summary.json'),JSON.stringify({version:2,trials,medians},null,2)+'\n');
}
