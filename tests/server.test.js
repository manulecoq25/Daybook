'use strict';
/* Server tests against a real Postgres: TEST_DATABASE_URL=postgres://... node tests/server.test.js
   Covers accounts, security rules, sync, live updates, push delivery and static files. */
const assert = require('assert');
const http = require('http');
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://postgres@localhost:5433/daybook?host=/tmp';
const { server, migrate, runReminders, pool } = require('../server');

let base, passed = 0;
const results = [];
async function t(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]); console.log('ok  ', name); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '→', e.message); }
}
function client(ip) {
  const jar = {};
  return async function call(path, opt = {}) {
    const headers = Object.assign({ 'Content-Type': 'application/json', 'X-Daybook': '1', 'X-Forwarded-For': ip || '10.0.0.1' }, opt.headers || {});
    const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
    if (cookie) headers.Cookie = cookie;
    const r = await fetch(base + path, { method: opt.method || 'GET', headers, body: opt.raw !== undefined ? opt.raw : opt.body ? JSON.stringify(opt.body) : undefined, redirect: 'manual' });
    const sc = r.headers.get('set-cookie');
    if (sc) { const [kv] = sc.split(';'); const [k, v] = kv.split('='); if (v) jar[k] = v; else delete jar[k]; }
    let body = null; const text = await r.text(); try { body = JSON.parse(text); } catch (e) { body = text; }
    return { status: r.status, body, headers: r.headers, setCookie: sc };
  };
}

(async () => {
  await pool.query('drop schema public cascade; create schema public;');
  await migrate();
  await new Promise((r) => server.listen(0, r));
  base = 'http://127.0.0.1:' + server.address().port;
  const A = client('10.0.0.1'), B = client('10.0.0.2'), anon = client('10.0.0.3'), T1 = client('10.0.0.4'), T2 = client('10.0.0.5'), Z = client('10.0.0.6');
  let aUser, teamInvite, amaId, kofiId, general, dmId, itanvaId, zoeId;

  await t('health check answers', async () => { const r = await anon('/healthz'); assert.strictEqual(r.status, 200); });
  await t('new install offers the first account', async () => {
    const r = await anon('/api/me'); assert.strictEqual(r.status, 401); assert.strictEqual(r.body.canSignup, true);
  });
  await t('writes without the app header are refused (cross-site protection)', async () => {
    const r = await anon('/api/signup', { method: 'POST', headers: { 'X-Daybook': '' }, body: { email: 'x@y.z', password: '12345678' } });
    assert.strictEqual(r.status, 403);
  });
  await t('short password refused', async () => {
    const r = await A('/api/signup', { method: 'POST', body: { email: 'charles@example.com', password: 'short' } }); assert.strictEqual(r.status, 400);
  });
  await t('owner account created, session cookie is HttpOnly and SameSite', async () => {
    const r = await A('/api/signup', { method: 'POST', body: { email: 'Charles@Example.com', password: 'correct horse 1' } });
    assert.strictEqual(r.status, 200); aUser = r.body.user; assert.strictEqual(aUser.email, 'charles@example.com');
    assert.match(r.setCookie, /HttpOnly/); assert.match(r.setCookie, /SameSite=Lax/);
    assert.strictEqual((await A('/api/me')).body.user.id, aUser.id);
  });
  await t('nobody else can create an account afterwards', async () => {
    const r = await B('/api/signup', { method: 'POST', body: { email: 'intruder@example.com', password: 'password123' } });
    assert.strictEqual(r.status, 403);
    assert.strictEqual((await anon('/api/me')).body.canSignup, false);
  });
  await t('signed-out requests get nothing', async () => {
    assert.strictEqual((await anon('/api/sync')).status, 401);
    assert.strictEqual((await anon('/api/ops', { method: 'POST', body: { ops: [] } })).status, 401);
  });
  await t('wrong password refused; 10 failures lock that address only', async () => {
    const X = client('10.9.9.9');
    for (let i = 0; i < 10; i++) assert.strictEqual((await X('/api/login', { method: 'POST', body: { email: 'charles@example.com', password: 'nope' + i } })).status, 401);
    assert.strictEqual((await X('/api/login', { method: 'POST', body: { email: 'charles@example.com', password: 'correct horse 1' } })).status, 429);
    const Y = client('10.8.8.8');
    assert.strictEqual((await Y('/api/login', { method: 'POST', body: { email: 'charles@example.com', password: 'correct horse 1' } })).status, 200);
  });
  await t('save tasks, projects and notes; update, delete, read back changes since a point', async () => {
    let r = await A('/api/ops', { method: 'POST', body: { ops: [
      { t: 'set', c: 'tasks', id: 't1', data: { title: 'Call Moja', status: 'open' } },
      { t: 'set', c: 'projects', id: 'p1', data: { name: 'Moja' } },
      { t: 'set', c: 'tasks', id: 't2', data: { title: 'Temp', status: 'open' } },
      { t: 'set', c: 'notes', id: 'n1', data: { kind: 'journal', title: 'Monday', body: 'Good day' } }] } });
    assert.strictEqual(r.status, 200);
    const full = await A('/api/sync?since=0');
    assert.strictEqual(full.body.rows.length, 4);
    assert.strictEqual(full.body.rows.find((x) => x.c === 'notes').data.body, 'Good day');
    const mark = full.body.rev;
    await A('/api/ops', { method: 'POST', body: { ops: [{ t: 'set', c: 'tasks', id: 't1', data: { title: 'Call Moja back', status: 'open' } }, { t: 'del', c: 'tasks', id: 't2' }] } });
    const d = await A('/api/sync?since=' + mark);
    assert.strictEqual(d.body.rows.length, 2);
    assert.strictEqual(d.body.rows.find((x) => x.id === 't1').data.title, 'Call Moja back');
    assert.strictEqual(d.body.rows.find((x) => x.id === 't2').deleted, true);
  });
  await t('bad operations are ignored, oversized requests refused', async () => {
    await A('/api/ops', { method: 'POST', body: { ops: [{ t: 'set', c: 'users', id: 'x', data: {} }, { t: 'set', c: 'tasks', id: 'a/b', data: {} }, { t: 'set', c: 'tasks', id: 'arr', data: [1] }] } });
    const rows = (await A('/api/sync?since=0')).body.rows;
    assert(!rows.some((r) => ['x', 'a/b', 'arr'].includes(r.id)));
    const big = await A('/api/ops', { method: 'POST', body: { ops: [{ t: 'set', c: 'tasks', id: 'big', data: { s: 'x'.repeat(2.2e6) } }] } });
    assert.strictEqual(big.status, 413);
  });
  await t('a second user (if sign-up is opened) sees none of the owner’s data', async () => {
    process.env.OPEN_SIGNUP = 'true';
    const r = await B('/api/signup', { method: 'POST', body: { email: 'other@example.com', password: 'password123' } });
    process.env.OPEN_SIGNUP = '';
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await B('/api/sync?since=0')).body.rows.length, 0);
    await B('/api/ops', { method: 'POST', body: { ops: [{ t: 'del', c: 'tasks', id: 't1' }] } });
    assert.strictEqual((await A('/api/sync?since=0')).body.rows.find((x) => x.id === 't1').deleted, false);
  });
  await t('live update reaches another open device within a second', async () => {
    const me = await A('/api/me');
    const cookie = 'db_s=' + (await (async () => { const r = await client('10.7.7.7')('/api/login', { method: 'POST', body: { email: 'charles@example.com', password: 'correct horse 1' } }); return r.setCookie.split(';')[0].split('=')[1]; })());
    const got = await new Promise((resolve, reject) => {
      const req = http.get(base + '/api/events', { headers: { Cookie: cookie } }, (res) => {
        let buf = '';
        res.on('data', (c) => { buf += c; if (buf.includes('event: change')) { req.destroy(); resolve(true); } });
      });
      req.on('error', () => {});
      setTimeout(() => A('/api/ops', { method: 'POST', body: { ops: [{ t: 'set', c: 'tasks', id: 'live', data: { title: 'Live' } }] } }), 200);
      setTimeout(() => { req.destroy(); reject(new Error('no live event within 1.5 s')); }, 1500);
    });
    assert(got && me.body.user);
  });
  await t('push: only real https subscriptions accepted', async () => {
    assert.strictEqual((await A('/api/push/key')).body.publicKey.length > 40, true);
    const r = await A('/api/push/subscribe', { method: 'POST', body: { sub: { endpoint: 'http://evil.example/x', keys: { p256dh: 'a', auth: 'b' } } } });
    assert.strictEqual(r.status, 400);
  });
  await t('push: a due reminder is delivered once, encrypted, and dead devices are removed', async () => {
    const hits = []; let reply = 201;
    const { execSync } = require('child_process');
    execSync('openssl req -x509 -newkey rsa:2048 -nodes -keyout /tmp/push-key.pem -out /tmp/push-cert.pem -days 1 -subj /CN=127.0.0.1 2>/dev/null');
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; // test-only: trust the throwaway certificate of the fake push service
    const fs = require('fs');
    const push = require('https').createServer({ key: fs.readFileSync('/tmp/push-key.pem'), cert: fs.readFileSync('/tmp/push-cert.pem') }, (req, res) => { let n = 0; req.on('data', (c) => (n += c.length)); req.on('end', () => { hits.push({ h: req.headers, n }); res.writeHead(reply); res.end(); }); });
    await new Promise((r) => push.listen(0, r));
    const endpoint = 'https://127.0.0.1:' + push.address().port + '/send/abc';
    const keys = { p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', auth: 'tBHItJI5svbpez7KI4CCXg' };
    await pool.query('insert into push_subs (endpoint, user_id, sub, tz) values ($1, $2, $3, $4)', [endpoint, aUser.id, { endpoint, keys }, 'Africa/Porto-Novo']);
    await A('/api/ops', { method: 'POST', body: { ops: [{ t: 'set', c: 'tasks', id: 'rem1', data: { title: 'Board call', status: 'open', due: '2026-12-14', time: '10:00' } }] } });
    const now = Date.parse('2026-12-14T08:46:00Z');
    await runReminders(now);
    assert.strictEqual(hits.length, 1, 'one push sent');
    assert.match(hits[0].h.authorization || '', /^vapid t=/);
    assert.strictEqual(hits[0].h['content-encoding'], 'aes128gcm');
    assert(hits[0].n > 50, 'payload is encrypted');
    await runReminders(now + 60000);
    assert.strictEqual(hits.length, 1, 'not sent twice');
    reply = 410;
    await A('/api/ops', { method: 'POST', body: { ops: [{ t: 'set', c: 'tasks', id: 'rem2', data: { title: 'Second', status: 'open', due: '2026-12-14', time: '10:01' } }] } });
    await runReminders(now + 120000);
    assert.strictEqual((await pool.query('select count(*)::int n from push_subs where endpoint = $1', [endpoint])).rows[0].n, 0);
    push.close();
  });
  await t('app files served with security headers; no path escapes', async () => {
    const r = await fetch(base + '/');
    assert.strictEqual(r.status, 200);
    assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.strictEqual(r.headers.get('cache-control'), 'no-cache');
    const sw = await fetch(base + '/sw.js'); assert.strictEqual(sw.status, 200);
    const font = await fetch(base + '/fonts/young-serif-latin-400-normal.woff2'); assert.match(font.headers.get('cache-control'), /max-age/);
    for (const p of ['/../server.js', '/%2e%2e/server.js', '/..%2fpackage.json']) assert.notStrictEqual((await fetch(base + p)).status, 200, p);
  });
  await t('AI: off without a key, on with one; every action returns checked JSON', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    assert.strictEqual((await A('/api/ai/status')).body.enabled, false);
    assert.strictEqual((await A('/api/ai', { method: 'POST', body: { action: 'clean', text: 'x' } })).status, 503);
    const seen = [];
    const fake = http.createServer((req, res) => {
      let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => {
        const j = JSON.parse(b); seen.push({ key: req.headers['x-api-key'], body: j });
        if (j.tool_choice) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'tool_choice: type "tool" and "any" are not supported for this model.' } })); }
        const props = Object.keys(((j.output_config || {}).format || {}).schema ? j.output_config.format.schema.properties : {});
        assert.strictEqual(j.output_config.format.schema.additionalProperties, false);
        const name = props.includes('actions') ? 'agenda_plan' : props.includes('answer') ? 'answer' : props.includes('status') ? 'project_review' : props.includes('summary') ? 'summary_and_tasks' : 'tidy_text';
        const input = {
          tidy_text: { text: 'Bonjour.' },
          summary_and_tasks: { summary: 'S', tasks: [{ title: 'Call Moja', due: '2026-12-16', pri: 5 }, { title: '' }] },
          project_review: { status: 'ok', risks: ['r'], tasks: [{ title: 'Kick-off', due: '2026-12-17', time: '10:00', meeting: true }] },
          answer: { answer: 'From your notes.', notes: ['n1', 'not-mine'] },
          agenda_plan: { reply: 'ok', actions: [{ op: 'add', id: '', title: 'Meeting: Moja', due: '2026-12-18', time: '15:00', project: '', who: '', meeting: true, pri: 0 }, { op: 'move', id: 'forged', title: 'x', due: '2026-12-18', time: '', project: '', who: '', meeting: false, pri: 0 }] },
        }[name] || {};
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(input) }] }));
      });
    });
    await new Promise((r) => fake.listen(0, r));
    process.env.ANTHROPIC_API_KEY = 'test-key';
    process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:' + fake.address().port;
    try {
      assert.strictEqual((await A('/api/ai/status')).body.enabled, true);
      assert.strictEqual((await anon('/api/ai', { method: 'POST', body: { action: 'clean', text: 'x' } })).status, 401);
      assert.strictEqual((await A('/api/ai', { method: 'POST', body: { action: 'constructor', text: 'x' } })).status, 400);
      const c = await A('/api/ai', { method: 'POST', body: { action: 'clean', text: 'euh bonjour', lang: 'fr' } });
      assert.strictEqual(c.body.text, 'Bonjour.');
      assert.strictEqual(seen[0].key, 'test-key'); assert.match(seen[0].body.system, /Never translate/);
      const x = await A('/api/ai', { method: 'POST', body: { action: 'extract', text: 'call moja wed', lang: 'en', today: '2026-12-14', projects: ['Moja'] } });
      assert.deepStrictEqual(x.body.tasks.map((t) => [t.title, t.due, t.pri]), [['Call Moja', '2026-12-16', 0]]);
      assert.match(seen[1].body.system, /Today is 2026-12-14/); assert.match(seen[1].body.system, /English/);
      const k = await A('/api/ai', { method: 'POST', body: { action: 'coach', text: 'Name: Moja' } });
      assert.strictEqual(k.body.tasks[0].meet, true); assert.strictEqual(k.body.tasks[0].time, '10:00');
      await A('/api/ops', { method: 'POST', body: { ops: [{ t: 'set', c: 'notes', id: 'n1', data: { id: 'n1', title: 'Audiobooks', body: 'Itanva audio', upd: 5 } }] } });
      const q = await A('/api/ai', { method: 'POST', body: { action: 'ask', question: 'ideas?' } });
      assert.deepStrictEqual(q.body.notes, ['n1']); // ids not in your notes are dropped
      assert.match(seen[3].body.messages[0].content, /Itanva audio/);
      assert.strictEqual((await A('/api/ai', { method: 'POST', body: { action: 'clean', text: '   ' } })).status, 400);
      const pl = await A('/api/ai', { method: 'POST', body: { action: 'assist', question: 'meeting with Moja Thursday', text: '- id:t1 | Thu 2026-12-18 10:00 | Board call', ids: ['t1'] } });
      assert.strictEqual(pl.body.actions.length, 1); assert.strictEqual(pl.body.actions[0].meet, true); // the move with an unknown id is dropped
      assert.strictEqual((await A('/api/ai', { method: 'POST', body: { action: 'assist', question: ' ' } })).status, 400);
    } finally {
      fake.close(); delete process.env.ANTHROPIC_API_KEY; delete process.env.ANTHROPIC_BASE_URL;
    }
  });
  await t('team: create, invite, join by link; only members see the team', async () => {
    assert.strictEqual((await A('/api/team')).body.team, null);
    const c = await A('/api/team', { method: 'POST', body: { name: 'Babi Life', me: 'Charles' } });
    assert.strictEqual(c.status, 200);
    const inv = await A('/api/team/invite', { method: 'POST' }); assert.ok(inv.body.token.length > 20);
    teamInvite = inv.body.token;
    assert.strictEqual((await anon('/api/invite?token=' + teamInvite)).body.team, 'Babi Life');
    assert.strictEqual((await anon('/api/invite?token=' + 'x'.repeat(30))).status, 404);
    assert.strictEqual((await T1('/api/signup', { method: 'POST', body: { email: 'ama@example.com', password: 'password123', name: 'Ama', invite: 'y'.repeat(30) } })).status, 403);
    const j = await T1('/api/signup', { method: 'POST', body: { email: 'ama@example.com', password: 'password123', name: 'Ama', invite: teamInvite } });
    assert.strictEqual(j.status, 200); amaId = j.body.user.id;
    const j2 = await T2('/api/signup', { method: 'POST', body: { email: 'kofi@example.com', password: 'password123', name: 'Kofi', invite: teamInvite } });
    kofiId = j2.body.user.id;
    const tm = await T1('/api/team'); assert.strictEqual(tm.body.team.name, 'Babi Life'); assert.strictEqual(tm.body.members.length, 3);
    assert.strictEqual((await T1('/api/team/invite', { method: 'POST' })).status, 403); // only the owner invites
    assert.strictEqual((await B('/api/chat/channels')).status, 403); // not in the team
  });
  await t('team: channel messages, unread counts, private direct messages', async () => {
    const chs = (await A('/api/chat/channels')).body.channels; general = chs.find((c) => c.name === 'general');
    assert.ok(general);
    const s = await T1('/api/chat/send', { method: 'POST', body: { ch: general.id, body: 'Hello team, call at 10? @Charles' } });
    assert.strictEqual(s.status, 200);
    assert.strictEqual((await A('/api/chat/channels')).body.channels.find((c) => c.id === general.id).unread, 1);
    const msgs = (await A('/api/chat/messages?ch=' + general.id)).body.messages;
    assert.strictEqual(msgs[msgs.length - 1].body, 'Hello team, call at 10? @Charles');
    await A('/api/chat/read', { method: 'POST', body: { ch: general.id, id: msgs[msgs.length - 1].id } });
    assert.strictEqual((await A('/api/chat/channels')).body.channels.find((c) => c.id === general.id).unread, 0);
    const dm = (await A('/api/chat/channels', { method: 'POST', body: { kind: 'dm', members: [amaId] } })).body.channel;
    const dm2 = (await T1('/api/chat/channels', { method: 'POST', body: { kind: 'dm', members: [aUser.id] } })).body.channel;
    assert.strictEqual(dm.id, dm2.id); // the same conversation from both sides
    dmId = dm.id;
    await A('/api/chat/send', { method: 'POST', body: { ch: dm.id, body: 'Private: the budget' } });
    assert.strictEqual((await T2('/api/chat/messages?ch=' + dm.id)).status, 404);
    assert.ok(!(await T2('/api/chat/channels')).body.channels.some((c) => c.id === dm.id));
    assert.strictEqual((await T2('/api/chat/send', { method: 'POST', body: { ch: dm.id, body: 'sneak' } })).status, 404);
    assert.strictEqual((await T2('/api/chat/delete', { method: 'POST', body: { id: msgs[msgs.length - 1].id } })).status, 404); // not her message
  });
  await t('team: files and 30-second voice notes, served safely, only to the right people', async () => {
    const up = await T1('/api/files', { method: 'POST', raw: Buffer.from('<script>alert(1)</script>'), headers: { 'Content-Type': 'text/html', 'X-File-Name': encodeURIComponent('plan.html') } });
    assert.strictEqual(up.status, 200);
    await T1('/api/chat/send', { method: 'POST', body: { ch: dmId, file: up.body.file.id } });
    const dl = await A('/api/files/' + up.body.file.id);
    assert.strictEqual(dl.status, 200); assert.strictEqual(dl.headers.get('content-type'), 'application/octet-stream');
    assert.match(dl.headers.get('content-disposition'), /^attachment/); assert.match(dl.headers.get('content-security-policy'), /sandbox/);
    assert.strictEqual((await T2('/api/files/' + up.body.file.id)).status, 404); // Kofi isn't in that conversation
    const long = await T1('/api/files', { method: 'POST', raw: Buffer.alloc(1000), headers: { 'Content-Type': 'audio/mp4', 'X-Voice': '1', 'X-Duration': '45' } });
    assert.strictEqual(long.status, 400);
    const v = await T1('/api/files', { method: 'POST', raw: Buffer.alloc(5000, 1), headers: { 'Content-Type': 'audio/mp4', 'X-Voice': '1', 'X-Duration': '12.3' } });
    assert.strictEqual(v.body.file.dur, 12.3);
    await T1('/api/chat/send', { method: 'POST', body: { ch: general.id, file: v.body.file.id } });
    const part = await T2('/api/files/' + v.body.file.id, { headers: { Range: 'bytes=0-99' } });
    assert.strictEqual(part.status, 206); assert.strictEqual(part.headers.get('content-range'), 'bytes 0-99/5000'); assert.strictEqual(part.headers.get('content-type'), 'audio/mp4');
    const big = await T1('/api/files', { method: 'POST', raw: Buffer.alloc(11 * 1024 * 1024), headers: { 'Content-Type': 'application/pdf' } });
    assert.strictEqual(big.status, 413);
    assert.strictEqual((await A('/api/chat/files?ch=' + dmId)).body.files.length, 1);
  });
  await t('team: shared projects and tasks sync to members only, never into personal data', async () => {
    const ops = [{ t: 'set', c: 'projects', id: 'tp1', data: { id: 'tp1', name: 'Launch', team: true } },
      { t: 'set', c: 'tasks', id: 'tt1', data: { id: 'tt1', title: 'Record the promo', proj: 'tp1', team: true, status: 'open', who: amaId, due: '2026-12-14', time: '10:00' } }];
    assert.strictEqual((await A('/api/team/ops', { method: 'POST', body: { ops } })).status, 200);
    const s = (await T1('/api/team/sync?since=0')).body.rows;
    assert.ok(s.some((r) => r.id === 'tt1' && r.data.who === amaId));
    assert.ok(!(await T1('/api/sync?since=0')).body.rows.some((r) => r.id === 'tt1'));
    assert.strictEqual((await B('/api/team/sync?since=0')).status, 403);
  });
  await t('team sign-in: one person’s typos don’t lock out others on the same network', async () => {
    const office1 = client('10.9.9.9'), office2 = client('10.9.9.9');
    for (let i = 0; i < 10; i++) await office1('/api/login', { method: 'POST', body: { email: 'ama@example.com', password: 'wrong-' + i } });
    assert.strictEqual((await office1('/api/login', { method: 'POST', body: { email: 'ama@example.com', password: 'password123' } })).status, 429);
    assert.strictEqual((await office2('/api/login', { method: 'POST', body: { email: 'kofi@example.com', password: 'password123' } })).status, 200);
    assert.ok((await office2('/api/team')).body.team);
  });
  await t('team sign-in: owner reset link sets a new password, once, and signs out old devices', async () => {
    assert.strictEqual((await T1('/api/team/reset-link', { method: 'POST', body: { user: kofiId } })).status, 403); // only the owner
    assert.strictEqual((await A('/api/team/reset-link', { method: 'POST', body: { user: '00000000-0000-0000-0000-000000000000' } })).status, 404);
    const before = (await T1('/api/me')).status; assert.strictEqual(before, 200);
    const l = await A('/api/team/reset-link', { method: 'POST', body: { user: amaId } }); assert.strictEqual(l.status, 200);
    assert.strictEqual((await anon('/api/reset?token=' + l.body.token)).body.email, 'ama@example.com');
    const fresh = client('10.0.0.8');
    assert.strictEqual((await fresh('/api/reset', { method: 'POST', body: { token: l.body.token, password: 'short' } })).status, 400);
    const r = await fresh('/api/reset', { method: 'POST', body: { token: l.body.token, password: 'new password 9' } });
    assert.strictEqual(r.status, 200); assert.strictEqual((await fresh('/api/team')).body.team.name, 'Babi Life');
    assert.strictEqual((await T1('/api/me')).status, 401); // the old phone is signed out
    assert.strictEqual((await anon('/api/reset', { method: 'POST', body: { token: l.body.token, password: 'again again 1' } })).status, 404); // used once
    assert.strictEqual((await T1('/api/login', { method: 'POST', body: { email: 'ama@example.com', password: 'password123' } })).status, 401);
    assert.strictEqual((await T1('/api/login', { method: 'POST', body: { email: 'ama@example.com', password: 'new password 9' } })).status, 200);
  });
  await t('change your own password: needs the current one; other devices sign in again', async () => {
    const other = client('10.0.0.7');
    assert.strictEqual((await other('/api/login', { method: 'POST', body: { email: 'ama@example.com', password: 'new password 9' } })).status, 200);
    assert.strictEqual((await T1('/api/me/password', { method: 'POST', body: { current: 'nope nope', password: 'brand new 22' } })).status, 403);
    assert.strictEqual((await T1('/api/me/password', { method: 'POST', body: { current: 'new password 9', password: 'brand new 22' } })).status, 200);
    assert.strictEqual((await T1('/api/me')).status, 200); // this device stays in
    assert.strictEqual((await other('/api/me')).status, 401); // others are signed out
    assert.strictEqual((await other('/api/login', { method: 'POST', body: { email: 'ama@example.com', password: 'brand new 22' } })).status, 200);
  });
  await t('team: removing someone cuts their access at once', async () => {
    assert.strictEqual((await T1('/api/team/remove', { method: 'POST', body: { user: kofiId } })).status, 403); // only the owner
    assert.strictEqual((await A('/api/team/remove', { method: 'POST', body: { user: kofiId } })).status, 200);
    assert.strictEqual((await T2('/api/chat/channels')).status, 403);
    assert.strictEqual((await T2('/api/team/sync?since=0')).status, 403);
  });
  await t('several teams: only the person running Daybook creates them; people can be in several', async () => {
    assert.strictEqual((await T1('/api/team', { method: 'POST', body: { name: 'Sneaky' } })).status, 403); // a member can't create teams
    const it = await A('/api/team', { method: 'POST', body: { name: 'Itanva' } }); assert.strictEqual(it.status, 200);
    itanvaId = it.body.team.id;
    const mine = (await A('/api/teams')).body; assert.deepStrictEqual(mine.teams.map((x) => x.name), ['Babi Life', 'Itanva']); assert.strictEqual(mine.canCreate, true);
    assert.strictEqual((await T1('/api/teams')).body.canCreate, false);
    const inv = (await A(`/api/t/${itanvaId}/team/invite`, { method: 'POST' })).body.token;
    const j = await T1('/api/team/join', { method: 'POST', body: { invite: inv } }); assert.strictEqual(j.status, 200); assert.strictEqual(j.body.id, itanvaId);
    assert.strictEqual((await T1('/api/team/join', { method: 'POST', body: { invite: inv } })).status, 409);
    const zs = await Z('/api/signup', { method: 'POST', body: { email: 'zoe@example.com', password: 'password123', name: 'Zoé', invite: inv } });
    assert.strictEqual(zs.status, 200); zoeId = zs.body.user.id;
    assert.deepStrictEqual((await T1('/api/teams')).body.teams.map((x) => x.name), ['Babi Life', 'Itanva']);
    assert.deepStrictEqual((await Z('/api/teams')).body.teams.map((x) => x.name), ['Itanva']);
    assert.strictEqual((await T1('/api/team')).body.team.name, 'Babi Life'); // old address: first team joined
    assert.strictEqual((await T1(`/api/t/${itanvaId}/team`)).body.members.length, 3);
  });
  await t('several teams: each team’s channels, shared items and files stay inside it', async () => {
    const babiId = (await A('/api/team')).body.team.id;
    assert.strictEqual((await Z(`/api/t/${babiId}/chat/channels`)).status, 403);
    assert.strictEqual((await Z(`/api/t/${babiId}/team/sync?since=0`)).status, 403);
    assert.strictEqual((await Z(`/api/t/${babiId}/team/invite`, { method: 'POST' })).status, 403);
    assert.strictEqual((await Z(`/api/chat/messages?ch=${general.id}`)).status, 404);
    const babiFile = (await A(`/api/chat/messages?ch=${general.id}`)).body.messages.find((m) => m.file);
    assert.strictEqual((await Z('/api/files/' + babiFile.file.id)).status, 404); // a Babi Life voice note stays in Babi Life
    assert.strictEqual((await T1('/api/files/' + babiFile.file.id)).status, 200); // still fine for Ama, from any team
    const itGeneral = (await Z(`/api/t/${itanvaId}/chat/channels`)).body.channels.find((c) => c.name === 'general');
    assert.ok(!(await Z(`/api/t/${itanvaId}/chat/channels`)).body.channels.some((c) => c.id === general.id));
    await Z(`/api/t/${itanvaId}/chat/send`, { method: 'POST', body: { ch: itGeneral.id, body: 'Bonjour Itanva' } });
    assert.strictEqual((await A(`/api/t/${babiId}/chat/send`, { method: 'POST', body: { ch: itGeneral.id, body: 'wrong team' } })).status, 404);
    const un = (await A('/api/teams')).body.teams; assert.strictEqual(un.find((x) => x.name === 'Itanva').unread, 1);
    await A(`/api/t/${itanvaId}/team/ops`, { method: 'POST', body: { ops: [{ t: 'set', c: 'tasks', id: 'it1', data: { id: 'it1', title: 'Scan 100 books', team: true, who: zoeId, status: 'open' } }] } });
    assert.ok((await Z(`/api/t/${itanvaId}/team/sync?since=0`)).body.rows.some((r) => r.id === 'it1'));
    assert.ok(!(await T1(`/api/t/${babiId}/team/sync?since=0`)).body.rows.some((r) => r.id === 'it1'));
    assert.ok(!(await A('/api/team/sync?since=0')).body.rows.some((r) => r.id === 'it1')); // old address = first team
  });
  await t('several teams: removing someone from one team leaves the others', async () => {
    assert.strictEqual((await T1(`/api/t/${itanvaId}/team/remove`, { method: 'POST', body: { user: zoeId } })).status, 403);
    assert.strictEqual((await A(`/api/t/${itanvaId}/team/remove`, { method: 'POST', body: { user: amaId } })).status, 200);
    assert.deepStrictEqual((await T1('/api/teams')).body.teams.map((x) => x.name), ['Babi Life']);
    assert.strictEqual((await T1(`/api/t/${itanvaId}/chat/channels`)).status, 403);
    assert.strictEqual((await T1('/api/chat/channels')).status, 200);
  });
  await t('comments on tasks and milestones: team members only, roadblocks, private personal notes', async () => {
    const c = (body) => ({ method: 'POST', body });
    let r = await A('/api/comments', c({ team: itanvaId, target: 'task:it1', body: 'Scanner arrives Thursday', notify: [zoeId], title: 'Scan 100 books' }));
    assert.strictEqual(r.status, 200); const first = r.body.comment.id;
    r = await Z('/api/comments', c({ team: itanvaId, target: 'task:it1', kind: 'block', body: 'No scanner yet, stuck' })); assert.strictEqual(r.status, 200);
    const zc = r.body.comment.id;
    let cs = (await Z(`/api/comments?team=${itanvaId}&target=task:it1`)).body.comments;
    assert.deepStrictEqual(cs.map((x) => x.kind), ['note', 'block']);
    let k = (await A('/api/comments/counts')).body.counts.find((x) => x.team === itanvaId && x.target === 'task:it1');
    assert.strictEqual(k.n, 2); assert.strictEqual(k.blocked, true);
    await A('/api/comments', c({ team: itanvaId, target: 'task:it1', kind: 'clear', body: '' }));
    k = (await Z('/api/comments/counts')).body.counts.find((x) => x.team === itanvaId && x.target === 'task:it1');
    assert.strictEqual(k.blocked, false); assert.strictEqual(k.n, 2);
    // Ama left Itanva: she can't read or post there.
    assert.strictEqual((await T1(`/api/comments?team=${itanvaId}&target=task:it1`)).status, 403);
    assert.strictEqual((await T1('/api/comments', c({ team: itanvaId, target: 'task:it1', body: 'hi' }))).status, 403);
    assert.ok(!(await T1('/api/comments/counts')).body.counts.some((x) => x.team === itanvaId));
    // Milestones, and only your own comments can be deleted.
    assert.strictEqual((await A('/api/comments', c({ team: itanvaId, target: 'mile:p1:m1', body: 'On track' }))).status, 200);
    assert.strictEqual((await Z('/api/comments/delete', c({ team: itanvaId, id: first }))).status, 404);
    assert.strictEqual((await Z('/api/comments/delete', c({ team: itanvaId, id: zc }))).status, 200);
    cs = (await A(`/api/comments?team=${itanvaId}&target=task:it1`)).body.comments;
    assert.ok(cs.find((x) => x.id === zc).deleted && cs.find((x) => x.id === zc).body === '');
    // Personal comments stay private.
    assert.strictEqual((await A('/api/comments', c({ target: 'task:mine1', body: 'Call the printer first' }))).status, 200);
    assert.strictEqual((await A('/api/comments?target=task:mine1')).body.comments.length, 1);
    assert.strictEqual((await Z('/api/comments?target=task:mine1')).body.comments.length, 0);
    assert.strictEqual((await A('/api/comments', c({ target: 'nope', body: 'x' }))).status, 400);
    assert.strictEqual((await A('/api/comments', c({ target: 'task:x', body: '   ' }))).status, 400);
  });
  await t('sign out ends the session', async () => {
    assert.strictEqual((await A('/api/logout', { method: 'POST' })).status, 200);
    assert.strictEqual((await A('/api/me')).status, 401);
  });

  console.log(`\n${passed}/${results.length} server tests passed`);
  require('fs').writeFileSync(__dirname + '/server-result.json', JSON.stringify(results, null, 1));
  server.close(); await pool.end(); process.exit(passed === results.length ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
