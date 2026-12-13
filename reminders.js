'use strict';
/* Which notifications are due right now for one person. Pure logic, no I/O, unit-tested.
   Times in tasks are local to the person ("2026-12-14" at "10:00"), so every
   comparison happens in their time zone (from their device, e.g. Africa/Porto-Novo). */

const DEFAULTS = { defRem: '15', morning: '08:00', digest: '07:30' };
const WINDOW_MS = 30 * 60 * 1000; // catch up on anything missed in the last 30 minutes
const pad = (n) => String(n).padStart(2, '0');

function tzParts(ms, tz) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const p = {};
  for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute };
}

// Local wall-clock time in a zone -> epoch milliseconds (handles DST).
function zoned(y, m, d, h, mi, tz) {
  const guess = Date.UTC(y, m - 1, d, h, mi);
  const off = (t) => { const p = tzParts(t, tz); return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi) - t; };
  let t = guess - off(guess);
  const o2 = off(t);
  if (guess - o2 !== t) t = guess - o2;
  return t;
}

function safeZone(tz) {
  try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); return tz; } catch (e) { return 'UTC'; }
}

function remindAt(t, s, tz) {
  if (!t || t.status !== 'open' || !t.due || !/^\d{4}-\d{2}-\d{2}$/.test(t.due)) return null;
  if (t.snooze) return Number(t.snooze);
  const r = t.rem || (t.time ? s.defRem : '');
  if (!r || r === 'off') return null;
  const [y, m, d] = t.due.split('-').map(Number);
  const hhmm = r === 'morning' ? s.morning : (t.time || s.morning);
  const [h, mi] = String(hhmm || '08:00').split(':').map(Number);
  return zoned(y, m, d, h || 0, mi || 0, tz) - (r === '15' ? 15 : r === '60' ? 60 : 0) * 60000;
}

function plan(tasks, settings, tzIn, now, sent) {
  const tz = safeZone(tzIn || 'UTC');
  const s = Object.assign({}, DEFAULTS, settings || {});
  const fr = s.lang === 'fr';
  const L = fr ? { at: 'À ', today: 'Aujourd’hui', chase: 'relancer ' } : { at: 'At ', today: 'Today', chase: 'chase ' };
  const out = [];
  for (const t of tasks) {
    const at = remindAt(t, s, tz);
    if (at == null || at > now || at < now - WINDOW_MS) continue;
    if (!t.snooze && at < (t.setAt || 0)) continue; // set after its own reminder time: don't alert
    const key = t.id + '|' + at;
    if (sent.has(key)) continue;
    const bits = [t.time ? L.at + t.time : L.today];
    if (t.wait) bits.push(L.chase + t.wait);
    out.push({ key, title: String(t.title || 'Task').slice(0, 120), body: bits.join(', '), tag: 'task-' + t.id, url: './#today' });
  }
  if (s.digest && s.digest !== 'off' && /^\d{2}:\d{2}$/.test(s.digest)) {
    const p = tzParts(now, tz);
    const td = `${p.y}-${pad(p.m)}-${pad(p.d)}`;
    const [h, mi] = s.digest.split(':').map(Number);
    const at = zoned(p.y, p.m, p.d, h, mi, tz);
    const key = 'digest|' + td;
    if (now >= at && now < at + 60 * 60000 && !sent.has(key)) {
      const open = tasks.filter((t) => t.status === 'open');
      const n = open.filter((t) => t.due === td).length;
      const l = open.filter((t) => t.due && t.due < td).length;
      const w = open.filter((t) => t.wait).length;
      const first = open.filter((t) => t.due && t.due <= td)
        .sort((a, b) => (a.due + (a.time || '99')).localeCompare(b.due + (b.time || '99')))[0];
      const body = fr
        ? `${n} tâche${n > 1 ? 's' : ''} aujourd’hui${l ? `, ${l} en retard` : ''}${w ? `, ${w} en attente d’autres personnes` : ''}.` +
          (first ? ` D’abord : ${first.title}${first.time ? ' à ' + first.time : ''}.` : '')
        : `${n} task${n === 1 ? '' : 's'} today${l ? `, ${l} carried over` : ''}${w ? `, ${w} waiting on others` : ''}.` +
          (first ? ` First: ${first.title}${first.time ? ' at ' + first.time : ''}.` : '');
      out.push({ key, title: fr ? 'Votre journée' : 'Your day', body, tag: 'daybook-digest', url: './#today' });
    }
  }
  return out;
}

module.exports = { plan, remindAt, zoned, tzParts, DEFAULTS };
