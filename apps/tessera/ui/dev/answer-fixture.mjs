// The same synthetic answer for visual review and the browser checks.
export const fence = (kind, body) => `\`\`\`${kind}\n${typeof body === 'string' ? body : JSON.stringify(body)}\n\`\`\``;
export const question = 'Will four study sessions get me to six hours this week?';
export const card = fence('card', { title: 'Study time this week', value: '6 h 15 min', tone: 'good', progress: { value: 6.25, max: 7.5, label: 'Hours studied' }, left: 'Goal: 6 h', right: '+15 min above goal' });
export const chart = fence('chart', { type: 'bar', title: 'Study time by session', labels: ['Mon', 'Tue', 'Thu', 'Sat'], series: [{ name: 'Minutes', data: [90, 90, 75, 120] }], unit: 'min' });
export const answer = ['**Yes, four sessions will put you just over your goal.**', 'Here’s how the time adds up across the week:', '| Session | Minutes gained |\n| --- | --- |\n| Monday | +90 |\n| Tuesday | +90 |\n| Thursday | +75 |\n| Saturday | +120 |\n| Total | +375 |', card, 'You need 360 minutes to reach your goal. This plan gives you 375.', '**You have a little room to spare.** If you need to cut one session short, you can trim up to 15 minutes and still hit six hours.', chart].join('\n\n');
export const diagram = '<div class="card"><b>How to use each session</b><div style="margin-top:.5em;display:flex;align-items:center;gap:.5em;flex-wrap:wrap"><span>Review</span><span class="muted">→</span><span>Practice</span><span class="muted">→</span><span>Recap</span></div></div>';

export const dial = `<style>
.gauge { display:grid; grid-template-columns:minmax(108px, 144px) minmax(0, 1fr); gap:14px; align-items:center; max-width:380px; }
.gauge svg { display:block; width:100%; height:auto; }
.gauge label { display:block; font-weight:600; }
.gauge output { display:block; font-size:1.4em; font-weight:600; font-variant-numeric:tabular-nums; }
.gauge input { display:block; width:100%; height:44px; margin:0; accent-color:var(--tessera-accent); }
</style>
<div class="gauge">
<svg viewBox="0 0 144 110" aria-hidden="true">
  <path d="M22 93 A58 58 0 1 1 122 93" fill="none" stroke="var(--tessera-border)" stroke-width="6" stroke-linecap="round"/>
  <path id="sweep" d="M22 93 A58 58 0 1 1 122 93" fill="none" stroke="var(--tessera-accent)" stroke-width="6" stroke-linecap="round" pathLength="100" stroke-dasharray="60 100"/>
  <path id="needle" d="M72 64V25" stroke="currentColor" stroke-width="2" stroke-linecap="round" transform="rotate(24 72 64)"/>
  <circle cx="72" cy="64" r="4" fill="currentColor"/>
</svg>
<div><label for="height">Altitude</label><output for="height" id="reading">1,200 m</output><input id="height" type="range" min="0" max="2000" step="50" value="1200"></div>
</div>
<script>
const input = document.querySelector('#height');
input.addEventListener('input', () => {
  const n = Number(input.value);
  document.querySelector('#reading').textContent = n.toLocaleString('en-US') + ' m';
  document.querySelector('#needle').setAttribute('transform', 'rotate(' + (n * .12 - 120) + ' 72 64)');
  document.querySelector('#sweep').setAttribute('stroke-dasharray', n / 20 + ' 100');
});
</script>`;

export const dialAnswer = (id) => [
  'Drag the slider to see how altitude reads on the dial.',
  fence('visual', id),
  'The sample starts at 1,200 metres. Compare that with the trail’s highest point:',
  fence('card', { title: 'Trail high point', value: '1,450', unit: 'm' }),
  'That leaves 250 metres of ascent from the starting reading.',
].join('\n\n');
