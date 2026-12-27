import test from 'node:test';
import assert from 'node:assert/strict';
import { metrics } from './metrics.mjs';

test('a local redraw moves before the next host picture, but is not a new picture', () => {
  const point=(t,type,y,phase='steady')=>({t,type,y,phase});
  const pic=(t,id,shift,scroll,phase='steady',marker=0x5a9ba1)=>({t,id,shift,scroll,phase,marker,w:400,h:800,age:55,frame:id});
  const r=metrics({
    raw:{draws:[pic(10,1,0,0),pic(24,1,-10,0),pic(52,2,-5,15),pic(80,3,0,40,'wheel'),pic(110,4,0,40,'wheel'),
      pic(200,5,-18,25,'app',0x5a9ba2),pic(240,6,0,40,'app',0x5a9ba2),pic(400,7,0,0,'map',0x5a9ba3)],
      inputs:[point(16,'pointerdown',50),point(20,'pointermove',40),point(45,'pointermove',30),point(70,'pointerup',30),point(75,'wheel',0,'wheel'),point(220,'pointerup',0,'app')],arrivals:[{mime:'image/jpeg'}]},
    stills:[4], profile:[412,915,2.625,true],windows:{clock:{start:500,end:1500,ms:1000,down:100,up:10}},
    scrollTraffic:{from:{down:20,up:0,t:0},to:{down:1020,up:10,t:1000}},
  });
  assert.equal(r.first_ms,4); assert.equal(r.trail_max_px,10); assert.equal(r.scroll_fps,20);
  // Draw at 24 catches up. Only 11 of the 50 ms have any trail at all,
  // although both coalesced moves saw a 10 px deficit at dispatch.
  assert.equal(r.trail_time_p50_px,0); assert.equal(r.trail_time_p90_px,10); assert.equal(r.steady_max_gap_ms,25);
  assert.equal(r.app_wrong_px,18); assert.equal(r.app_rest_ms,20); assert.equal(r.map_rest_ms,0);
  assert.equal(r.sharp_after_wheel_ms,35); assert.equal(r.scroll_down_Bps,1000);
  assert.equal(r.scroll_B_per_picture,1000); assert.equal(r.clock_B_per_picture,null);
});
