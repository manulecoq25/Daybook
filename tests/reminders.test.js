'use strict';
// Unit tests for reminder timing: node tests/reminders.test.js
const assert = require('assert');
const { plan, zoned } = require('../reminders');

const TZ = 'Africa/Porto-Novo'; // UTC+1, no daylight saving
const at = (iso) => Date.parse(iso);
const task = (o) => Object.assign({ id: 'a', title: 'Board call', status: 'open', due: '2026-12-14', time: '10:00' }, o);
let n = 0;
function t(name, fn) { fn(); n++; console.log('ok', name); }

t('local 10:00 in Porto-Novo is 09:00 UTC', () => {
  assert.strictEqual(zoned(2026, 12, 14, 10, 0, TZ), at('2026-12-14T09:00:00Z'));
});
t('daylight saving handled (Paris, summer)', () => {
  assert.strictEqual(zoned(2026, 7, 1, 10, 0, 'Europe/Paris'), at('2026-07-01T08:00:00Z'));
});
t('default reminder fires 15 min before, not earlier', () => {
  assert.strictEqual(plan([task()], {}, TZ, at('2026-12-14T08:44:00Z'), new Set()).length, 0);
  const out = plan([task()], {}, TZ, at('2026-12-14T08:45:30Z'), new Set());
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].title, 'Board call');
  assert.strictEqual(out[0].body, 'At 10:00');
});
t('already sent is not sent again', () => {
  const now = at('2026-12-14T08:46:00Z');
  const first = plan([task()], {}, TZ, now, new Set());
  assert.strictEqual(plan([task()], {}, TZ, now, new Set([first[0].key])).length, 0);
});
t('missed by more than 30 minutes is skipped (no stale pings)', () => {
  assert.strictEqual(plan([task()], {}, TZ, at('2026-12-14T09:20:00Z'), new Set()).length, 0);
});
t('reminder off never fires', () => {
  assert.strictEqual(plan([task({ rem: 'off' })], {}, TZ, at('2026-12-14T08:46:00Z'), new Set()).length, 0);
});
t('morning reminder uses the morning setting', () => {
  const tk = task({ time: '', rem: 'morning' });
  assert.strictEqual(plan([tk], { morning: '07:00' }, TZ, at('2026-12-14T05:59:00Z'), new Set()).length, 0);
  assert.strictEqual(plan([tk], { morning: '07:00' }, TZ, at('2026-12-14T06:00:30Z'), new Set()).length, 1);
});
t('snooze overrides the reminder time', () => {
  const tk = task({ snooze: at('2026-12-14T09:10:00Z') });
  assert.strictEqual(plan([tk], {}, TZ, at('2026-12-14T08:46:00Z'), new Set()).length, 0);
  assert.strictEqual(plan([tk], {}, TZ, at('2026-12-14T09:10:30Z'), new Set()).length, 1);
});
t('a task created after its own reminder time does not alert', () => {
  const tk = task({ setAt: at('2026-12-14T08:50:00Z') });
  assert.strictEqual(plan([tk], {}, TZ, at('2026-12-14T08:51:00Z'), new Set()).length, 0);
});
t('done and untimed tasks do not alert', () => {
  assert.strictEqual(plan([task({ status: 'done' }), task({ id: 'b', time: '' })], {}, TZ, at('2026-12-14T08:46:00Z'), new Set()).length, 0);
});
t('waiting-on tasks say who to chase', () => {
  assert.strictEqual(plan([task({ wait: 'BetPawa' })], {}, TZ, at('2026-12-14T08:46:00Z'), new Set())[0].body, 'At 10:00, chase BetPawa');
});
t('daily briefing once, in the hour after its time', () => {
  const tasks = [task(), task({ id: 'b', due: '2026-12-10', time: '' }), task({ id: 'c', due: '2026-12-20', wait: 'Moja' })];
  const s = { digest: '07:30', defRem: 'off' };
  assert.strictEqual(plan(tasks, s, TZ, at('2026-12-14T06:29:00Z'), new Set()).length, 0);
  const out = plan(tasks, s, TZ, at('2026-12-14T06:31:00Z'), new Set());
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].body, '1 task today, 1 carried over, 1 waiting on others. First: Board call.');
  assert.strictEqual(plan(tasks, s, TZ, at('2026-12-14T06:40:00Z'), new Set([out[0].key])).length, 0);
  assert.strictEqual(plan(tasks, s, TZ, at('2026-12-14T08:00:00Z'), new Set()).length, 0);
});
t('in French, reminders and the briefing are in French', () => {
  const tasks = [task(), task({ id: 'b', due: '2026-12-10', time: '' })];
  const out = plan(tasks, { digest: '07:30', defRem: 'off', lang: 'fr' }, TZ, at('2026-12-14T06:31:00Z'), new Set());
  assert.strictEqual(out[0].title, 'Votre journée');
  assert.strictEqual(out[0].body, '1 tâche aujourd’hui, 1 en retard. D’abord : Board call.');
  assert.match(plan([task()], { lang: 'fr' }, TZ, at('2026-12-14T08:45:30Z'), new Set())[0].body, /^À /);
});
t('unknown time zone falls back to UTC instead of crashing', () => {
  assert.strictEqual(plan([task()], {}, 'Not/AZone', at('2026-12-14T09:45:30Z'), new Set()).length, 1);
});
console.log(`\n${n} reminder tests passed`);
