// The mock's chats of "today" (dev/mock-server.mjs), at every minute of a day: all of them today's and in their order,
// so none ends before it begins, whatever the hour the browser suites run at.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const MIN = 60_000, HOUR = 60 * MIN;
const source = fs.readFileSync(new URL('../dev/mock-server.mjs', import.meta.url), 'utf8');
const rule = source.slice(source.indexOf('function seedSessions('), source.indexOf('  const ago = (ms) => t0 - ms;')).split('\n').slice(1).join('\n');
const todayAt = new Function('t0', 'HOUR', `${rule}\nreturn today;`);

test("the mock's chats of today are today's, in their order, at every minute of the day", () => {
  const midnight = new Date(2026, 5, 1).getTime();
  for (let m = 0; m < 24 * 60; m++) {
    const t0 = midnight + m * MIN + 30_000, today = todayAt(t0, HOUR);
    let later = t0;
    for (let ago = 1; ago <= 6 * 60; ago++) {
      const at = today(ago * MIN);
      if (at >= later || at < midnight) assert.fail(`at ${new Date(t0).toTimeString().slice(0, 5)}, ${ago} minutes ago is ${new Date(at).toTimeString().slice(0, 8)}, after ${ago - 1} minutes ago (${new Date(later).toTimeString().slice(0, 8)})`);
      if (m >= 6 * 60) assert.equal(at, t0 - ago * MIN);
      later = at;
    }
  }
});
