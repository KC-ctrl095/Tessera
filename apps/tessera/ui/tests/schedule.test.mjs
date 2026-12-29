// When a scheduled task runs (lib/schedule.ts): in words wherever they can say it, and the form's choices.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/schedule.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext } });
const { LAST_DAY, describeSchedule, planOf, scheduleOf, validSchedule } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
// (Some versions put a narrow space before AM and PM.)
const words = (s) => describeSchedule(s).replace(/\s/g, ' ');

test('a schedule reads as a person would say it', () => {
  for (const [code, said] of [
    ['0 */6 * * *', 'Every 6 hours'], ['0 0/6 * * *', 'Every 6 hours'], ['@every 6h', 'Every 6 hours'], ['@every 1 hour', 'Every hour'],
    ['*/5 * * * *', 'Every 5 minutes'], ['* * * * *', 'Every minute'], ['0 * * * *', 'Every hour'], ['@hourly', 'Every hour'], ['@every 45m', 'Every 45 minutes'], ['@every 90', 'Every 90 minutes'], ['@every 2d', 'Every 2 days'],
    ['30 * * * *', 'Every hour at 30 minutes past'], ['1 */6 * * *', 'Every 6 hours at 1 minute past'],
    ['0 */2 * * 1-5', 'Weekdays, every 2 hours'], ['*/30 * * * 0,6', 'Weekends, every 30 minutes'], ['0 9-17 * * 1-5', 'Weekdays, every hour from 9:00 AM to 5:00 PM'], ['*/15 9-17 * * 1-5', 'Weekdays, every 15 minutes from 9:00 AM to 5:45 PM'],
    ['0 18 * * *', 'Every day at 6:00 PM'], ['@daily', 'Every day at 12:00 AM'], ['0 0 8 * * *', 'Every day at 8:00 AM'], ['0 9 * * 1-7', 'Every day at 9:00 AM'],
    ['30 8 * * 1-5', 'Weekdays at 8:30 AM'], ['30 8 * * MON-FRI', 'Weekdays at 8:30 AM'], ['0 10 * * 0,6', 'Weekends at 10:00 AM'], ['@weekly', 'Every Sunday at 12:00 AM'],
    ['0 17 * * 5', 'Every Friday at 5:00 PM'], ['0 3 * * 7', 'Every Sunday at 3:00 AM'], ['0 9 * * 3,6', 'Wednesdays and Saturdays at 9:00 AM'], ['0 9 * * MON,wed,fri', 'Mon, Wed and Fri at 9:00 AM'],
    ['0 9 1 * *', 'Every month on the 1st at 9:00 AM'], ['5 9 22 * *', 'Every month on the 22nd at 9:05 AM'], ['0 9 1,15 * *', 'Every month on the 1st and 15th at 9:00 AM'], ['@monthly', 'Every month on the 1st at 12:00 AM'],
    ['0 9 25 12 *', 'Every year on Dec 25 at 9:00 AM'], ['0 9 15 1,4,7,10 *', 'Every year on Jan 15, Apr 15, Jul 15 and Oct 15 at 9:00 AM'], ['0 9 1,15 10-12,1-4 *', 'On the 1st and 15th at 9:00 AM, Oct to Apr'],
    ['0 18 * 10-12,1-4 *', 'Every day at 6:00 PM, Oct to Apr'], ['0 */6 * 6-8 *', 'Every 6 hours, Jun to Aug'], ['30 7 * 3,9 1-5', 'Weekdays at 7:30 AM in Mar and Sep'], ['0 9 * dec *', 'Every day at 9:00 AM in Dec'],
    ['0 8,20 * * *', 'Every day at 8:00 AM and 8:00 PM'], ['0,30 8 * * *', 'Every day at 8:00 AM and 8:30 AM'], ['0 */5 * * *', 'Every 5 hours from 12:00 AM to 8:00 PM'],
    // One date, with its year when that isn't this one.
    [`@once ${new Date().getFullYear()}-12-24 12:00`, 'Dec 24 at 12:00 PM'], ['@once 2019-03-05 09:30', 'Mar 5, 2019 at 9:30 AM'],
    // The last day of the month, whichever it is.
    ['0 9 L * *', 'Every month on the last day at 9:00 AM'], ['0 9 15,l * *', 'Every month on the 15th and last day at 9:00 AM'], ['30 7 L 2 *', 'Every year on the last day of Feb at 7:30 AM'],
    // Between two times, every so many hours.
    ['0 8-18/2 * * 1-6', 'Mon, Tue, Wed, Thu, Fri and Sat, every 2 hours from 8:00 AM to 6:00 PM'], ['0 8-18/5 * * *', 'Every 5 hours from 8:00 AM to 6:00 PM'], ['0 8,10,12,14,16 * * 1-5', 'Weekdays, every 2 hours from 8:00 AM to 4:00 PM'],
    // Whatever the server reads has its words.
    ['*/7 * * * *', 'Every 7 minutes, starting again each hour'], ['0 9 1 * 1', 'Every month on the 1st and every Monday at 9:00 AM'], ['0 9 1 * 1-5', 'Every month on the 1st and weekdays at 9:00 AM'], ['0 0 1-9 * *', 'Every month on the 1st to 9th at 12:00 AM'],
    ['0 9 1 * 0-6', 'Every day at 9:00 AM'], ['0 9 1-31 * 1', 'Every day at 9:00 AM'], ['0 9 1-31 * *', 'Every day at 9:00 AM'],
    ['5,12,40 * * * *', 'At 5, 12 and 40 minutes past every hour'], ['15,45 8-11 * * 1-5', 'Weekdays, at 15 and 45 minutes past, 8:00 AM to 11:59 AM'], ['*/15 8,9,12 * * *', 'Every 15 minutes, 8:00 AM to 9:59 AM and 12:00 PM to 12:59 PM'],
    ['0 1,2,3,5,8,13,21 * * *', 'Every day at 1:00 AM, 2:00 AM, 3:00 AM, 5:00 AM, 8:00 AM, 1:00 PM and 9:00 PM'], ['@every 90s', 'Every 90 seconds'], ['@every 120s', 'Every 2 minutes'],
    ['every morning', 'Invalid schedule'], ['', 'Invalid schedule'], ['@every 10s', 'Invalid schedule'],
  ]) assert.equal(words(code), said, code);
});

test('what the choices make is read back as the same choice', () => {
  const plans = [
    { on: 'days', days: [0, 1, 2, 3, 4, 5, 6], time: '09:00' }, { on: 'days', days: [1, 2, 3, 4, 5], time: '08:30' }, { on: 'days', days: [0, 3], time: '23:59' },
    { on: 'hours', n: 2, from: '08:00', to: '18:00', days: [1, 2, 3, 4, 5, 6] }, { on: 'hours', n: 1, from: '09:30', to: '17:30', days: [0, 1, 2, 3, 4, 5, 6] },
    { on: 'month', day: 31, time: '00:00' }, { on: 'month', day: LAST_DAY, time: '09:00' }, { on: 'once', date: '2026-12-24', time: '12:00' },
    ...[1, 5, 10, 15, 20, 30, 45, 90].map((n) => ({ on: 'every', n, unit: 'm' })), ...[1, 2, 3, 4, 6, 8, 12, 5, 24].map((n) => ({ on: 'every', n, unit: 'h' })), { on: 'every', n: 3, unit: 'd' },
  ];
  for (const plan of plans) assert.deepEqual(planOf(scheduleOf(plan)), plan, scheduleOf(plan));
  // An interval is counted from the last run, as the server always did it; only "Every hour" is on the hour.
  assert.equal(scheduleOf({ on: 'every', n: 6, unit: 'h' }), '@every 6h');
  assert.equal(scheduleOf({ on: 'every', n: 30, unit: 'm' }), '@every 30m');
  assert.equal(scheduleOf({ on: 'every', n: 1, unit: 'h' }), '0 * * * *');
  assert.equal(scheduleOf({ on: 'days', days: [1, 2, 3, 4, 5], time: '08:30' }), '30 8 * * 1-5');
  // Written by an agent: the same choices in the form. Every five hours of the clock is none of them (the last is four long).
  assert.deepEqual(planOf('0 */6 * * *'), { on: 'every', n: 6, unit: 'h' });
  assert.deepEqual(planOf('*/15 * * * *'), { on: 'every', n: 15, unit: 'm' });
  assert.equal(planOf('0 */5 * * *'), undefined);
  // Between two times: never after the second one, and from a later to an earlier one is none.
  assert.equal(scheduleOf({ on: 'hours', n: 2, from: '08:30', to: '18:00', days: [1, 2, 3, 4, 5] }), '30 8-17/2 * * 1-5');
  assert.equal(words('30 8-17/2 * * 1-5'), 'Weekdays, every 2 hours from 8:30 AM to 4:30 PM');
  assert.equal(validSchedule(scheduleOf({ on: 'hours', n: 2, from: '22:00', to: '06:00', days: [1] })), false);
});

test('what the server would turn down is no schedule here either', () => {
  for (const code of ['61 8 * * *', '0 24 * * *', '0 9 0 * *', '0 9 32 * *', '0 9 last * *', '0 9 * 13 *', '0 9 * * 8', '0 9 * * 5-1', '*/0 * * * *', '0 9 L-2 * *', '0 9 1, * *', '0 9 * *', '0 9 * * 1#2', '0 9 15W * *',
    '@once', '@once tomorrow 9:00', '@once 2026-02-29 09:00', '@once 2026-13-01 09:00', '@once 2026-12-24', '@once 2026-12-24 25:00', '@every', '@every 0h', '@yearly']) assert.equal(validSchedule(code), false, code);
  for (const code of ['0 9 * * *', '0 0 9 * * *', '0 9 ? * MON', '0 9 L * *', '0 9 1,L * *', '@once 2028-02-29 09:00', '@once 2026-12-24 9:00', '@every 1m', '@every 60s', '@daily']) assert.equal(validSchedule(code), true, code);
});
