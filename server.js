'use strict';
/* Daybook server: the app, accounts, sync and push reminders in one small Node process.
   Needs DATABASE_URL (Postgres). Everything else has a safe default. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const { Pool, Client } = require('pg');
const webpush = require('web-push');
const { plan } = require('./reminders');
const ai = require('./ai');
const makeTeam = require('./team');

const PORT = Number(process.env.PORT) || 3000;
const PUB = path.join(__dirname, 'public');
const openSignup = () => process.env.OPEN_SIGNUP === 'true'; // otherwise only the first account can be created
const COLLS = new Set(['tasks', 'projects', 'meta', 'notes']);
const scrypt = promisify(crypto.scrypt);

/* DATABASE_URL points at a Postgres instance. If DATABASE_NAME is set, Daybook keeps its data in a
   separate database of that name inside the instance, created on first start, so it can share an
   instance you already pay for without touching that instance's other databases. */
const DB_NAME = process.env.DATABASE_NAME || '';
if (DB_NAME && !/^[a-z_][a-z0-9_]{0,40}$/.test(DB_NAME)) throw new Error('DATABASE_NAME must be lowercase letters, digits or _');
const SSL = process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false;
function dbUrl() {
  const raw = process.env.DATABASE_URL || '';
  if (!DB_NAME || !raw) return raw;
  const m = raw.match(/^(postgres(?:ql)?:\/\/[^/?#]*)(\/[^?#]*)?(.*)$/);
  if (!m) throw new Error('DATABASE_URL is not a postgres:// address');
  return m[1] + '/' + DB_NAME + m[3];
}
async function ensureDatabase() {
  if (!DB_NAME) return;
  const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: SSL });
  await c.connect();
  try {
    const r = await c.query('select 1 from pg_database where datname = $1', [DB_NAME]);
    if (!r.rowCount) { await c.query(`create database ${DB_NAME}`); console.log('Created database ' + DB_NAME); }
  } finally { await c.end(); }
}
const pool = new Pool({ connectionString: dbUrl(), ssl: SSL, max: 5 });
const q = (text, params) => pool.query(text, params);
// eslint-disable-next-line no-use-before-define
const team = makeTeam({ q, pool, readJson: (...a) => readJson(...a), send: (...a) => send(...a), emit: (...a) => emit(...a), pushTo: (...a) => pushTo(...a) });

async function migrate() {
  await ensureDatabase();
  await q(`
    create sequence if not exists rev_seq;
    create table if not exists users (id uuid primary key default gen_random_uuid(), email text unique not null, pass text not null, created_at timestamptz not null default now());
    create table if not exists sessions (token_hash text primary key, user_id uuid not null references users(id) on delete cascade, created_at timestamptz not null default now(), seen_at timestamptz not null default now());
    create table if not exists password_resets (token_hash text primary key, user_id uuid not null references users(id) on delete cascade, created_by uuid, expires_at timestamptz not null, used boolean not null default false);
    create table if not exists items (user_id uuid not null references users(id) on delete cascade, coll text not null, id text not null, data jsonb, deleted boolean not null default false, rev bigint not null default nextval('rev_seq'), updated_at timestamptz not null default now(), primary key (user_id, coll, id));
    create index if not exists items_user_rev on items (user_id, rev);
    create table if not exists push_subs (endpoint text primary key, user_id uuid not null references users(id) on delete cascade, sub jsonb not null, tz text not null default 'UTC', ua text, updated_at timestamptz not null default now());
    create table if not exists push_log (user_id uuid not null, key text not null, sent_at timestamptz not null default now(), primary key (user_id, key));
    create table if not exists kv (k text primary key, v jsonb not null);
  ` + team.SCHEMA);
}

/* ---------- passwords and sessions ---------- */
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}
async function checkPassword(pw, stored) {
  const [kind, s, h] = String(stored).split('$');
  if (kind !== 'scrypt') return false;
  const key = await scrypt(pw, Buffer.from(s, 'base64'), 64, { N: 16384, r: 8, p: 1 });
  const want = Buffer.from(h, 'base64');
  return want.length === key.length && crypto.timingSafeEqual(want, key);
}
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
const secure = (req) => (req.headers['x-forwarded-proto'] || '').startsWith('https');
function setSession(req, res, token) {
  const parts = [`db_s=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${token ? 31536000 : 0}`];
  if (secure(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}
async function newSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  await q('insert into sessions (token_hash, user_id) values ($1, $2)', [sha(token), userId]);
  setSession(req, res, token);
}
async function currentUser(req) {
  const t = cookies(req).db_s;
  if (!t || t.length > 100) return null;
  const r = await q(`update sessions set seen_at = now() where token_hash = $1
                     returning user_id, (select email from users where id = user_id) as email, (select name from users where id = user_id) as name`, [sha(t)]);
  return r.rows[0] ? { id: r.rows[0].user_id, email: r.rows[0].email, name: r.rows[0].name || '' } : null;
}

/* Slow down password guessing: 10 failed attempts per person and address, 50 per address, in 15 minutes.
   Counting per person means one teammate's typos can't lock out everyone on the same office or mobile network. */
const fails = new Map();
function limited(keys) {
  const now = Date.now();
  return keys.some((k) => { const f = fails.get(k); return f && now - f.t < 15 * 60000 && f.n >= (k.startsWith('ip:') ? 50 : 10); });
}
function failed(keys) {
  const now = Date.now();
  for (const k of keys) { const f = fails.get(k); fails.set(k, f && now - f.t < 15 * 60000 ? { t: f.t, n: f.n + 1 } : { t: now, n: 1 }); }
}

/* ---------- live updates (server-sent events) ---------- */
const streams = new Map(); // user id -> Set of responses
function notify(userId, rev) { emit(userId, 'change', rev); }
function emit(userId, event, data) {
  for (const res of streams.get(userId) || []) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/* ---------- push ---------- */
let vapid = null;
async function vapidKeys() {
  if (vapid) return vapid;
  const r = await q("select v from kv where k = 'vapid'");
  if (r.rows[0]) vapid = r.rows[0].v;
  else {
    const k = webpush.generateVAPIDKeys();
    await q("insert into kv (k, v) values ('vapid', $1) on conflict (k) do nothing", [k]);
    vapid = (await q("select v from kv where k = 'vapid'")).rows[0].v;
  }
  const subject = process.env.VAPID_SUBJECT || process.env.RENDER_EXTERNAL_URL || 'mailto:daybook@example.com';
  webpush.setVapidDetails(subject, vapid.publicKey, vapid.privateKey);
  return vapid;
}
async function sendTo(subs, payload) {
  await vapidKeys();
  let sent = 0;
  for (const s of subs) {
    try { await webpush.sendNotification(s.sub, JSON.stringify(payload), { TTL: 3600, urgency: 'high' }); sent++; }
    catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) await q('delete from push_subs where endpoint = $1', [s.endpoint]);
      else console.error('push failed', e.statusCode || '', String(e.body || e.message).slice(0, 200));
    }
  }
  return sent;
}
async function pushTo(userIds, payload) {
  if (!userIds.length) return 0;
  const subs = (await q('select endpoint, sub from push_subs where user_id = any($1::uuid[])', [userIds])).rows;
  return sendTo(subs, payload);
}
async function runReminders(now = Date.now()) {
  const lock = await pool.connect();
  try {
    const got = await lock.query('select pg_try_advisory_lock(424242) as ok');
    if (!got.rows[0].ok) return 0;
    try { return await remindersLocked(lock, now); } finally { await lock.query('select pg_advisory_unlock(424242)'); }
  } finally { lock.release(); }
}
async function remindersLocked(lock, now) {
  {
    let total = 0;
    const subs = (await lock.query('select endpoint, user_id, sub, tz from push_subs')).rows;
    const byUser = new Map();
    for (const s of subs) { if (!byUser.has(s.user_id)) byUser.set(s.user_id, []); byUser.get(s.user_id).push(s); }
    for (const [uid, list] of byUser) {
      const items = (await lock.query("select coll, id, data from items where user_id = $1 and not deleted and coll in ('tasks','meta')", [uid])).rows;
      const tasks = items.filter((r) => r.coll === 'tasks').map((r) => Object.assign({}, r.data, { id: r.id })).concat(await team.assignedTasks(lock, uid));
      const settingsRow = items.find((r) => r.coll === 'meta' && r.id === 'settings');
      const sentRows = (await lock.query("select key from push_log where user_id = $1 and sent_at > now() - interval '2 days'", [uid])).rows;
      const due = plan(tasks, settingsRow ? settingsRow.data : {}, list[0].tz, now, new Set(sentRows.map((r) => r.key)));
      for (const n of due) {
        await lock.query('insert into push_log (user_id, key) values ($1, $2) on conflict do nothing', [uid, n.key]);
        total += await sendTo(list, { title: n.title, body: n.body, tag: n.tag, url: n.url });
      }
    }
    await lock.query("delete from push_log where sent_at < now() - interval '3 days'");
    return total;
  }
}

/* AI: at most 120 requests per person per hour, so a stuck button can't run up the bill. */
const aiHits = new Map();
function aiLimited(uid) {
  const now = Date.now(), h = (aiHits.get(uid) || []).filter((t) => now - t < 3600e3);
  if (h.length >= 120) { aiHits.set(uid, h); return true; }
  h.push(now); aiHits.set(uid, h); return false;
}

/* ---------- HTTP ---------- */
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.webmanifest': 'application/manifest+json',
  '.json': 'application/json', '.png': 'image/png', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml' };
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
function base(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', CSP);
}
function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
function readJson(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0, big = false; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) big = true; else chunks.push(c); if (size > 20 * limit) req.destroy(); });
    req.on('end', () => {
      if (big) return reject(Object.assign(new Error('That change is too large to save.'), { code: 413 }));
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(Object.assign(new Error('Bad JSON'), { code: 400 })); }
    });
    req.on('error', reject);
  });
}
function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.normalize(path.join(PUB, rel));
  if (!file.startsWith(PUB + path.sep)) { res.writeHead(403); return res.end(); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    const ext = path.extname(file);
    const fresh = ['.html', '.js', '.webmanifest'].includes(ext);
    res.writeHead(200, { 'Content-Type': TYPES[ext] || 'application/octet-stream', 'Cache-Control': fresh ? 'no-cache' : 'public, max-age=2592000',
      ...(rel === '/sw.js' ? { 'Service-Worker-Allowed': '/' } : {}) });
    fs.createReadStream(file).pipe(res);
  });
}
const validEmail = (e) => typeof e === 'string' && e.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const validId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 100 && !id.includes('/');

async function api(req, res, url) {
  const p = url.pathname;
  if (req.method !== 'GET' && req.headers['x-daybook'] !== '1') return send(res, 403, { error: 'Missing app header' });
  // Render's proxy appends the real client address last; earlier entries can be forged by the client.
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',').pop().trim();

  if (p === '/api/signup' && req.method === 'POST') {
    const b = await readJson(req, 10000);
    const email = String(b.email || '').trim().toLowerCase();
    if (!validEmail(email) || typeof b.password !== 'string' || b.password.length < 8 || b.password.length > 200)
      return send(res, 400, { error: 'Enter a valid email and a password of at least 8 characters.' });
    const count = (await q('select count(*)::int as n from users')).rows[0].n;
    const inv = b.invite ? await team.inviteTeam(b.invite) : null;
    if (b.invite && !inv) return send(res, 403, { error: 'This invitation has expired or was used up. Ask for a new link.' });
    if (count > 0 && !openSignup() && !inv) return send(res, 403, { error: 'This Daybook already has its owner. Sign in instead.' });
    try {
      const name = typeof b.name === 'string' ? b.name.trim().slice(0, 60) : '';
      const u = (await q('insert into users (email, pass, name) values ($1, $2, $3) returning id, email, name', [email, await hashPassword(b.password), name])).rows[0];
      if (inv) await team.join(b.invite, u.id);
      await newSession(req, res, u.id);
      return send(res, 200, { user: u });
    } catch (e) {
      if (e.code === '23505') return send(res, 409, { error: 'That email already has an account. Sign in instead.' });
      throw e;
    }
  }
  if (p === '/api/login' && req.method === 'POST') {
    const b = await readJson(req, 10000);
    const email = String(b.email || '').trim().toLowerCase();
    const keys = ['ip:' + ip, 'ipe:' + ip + '|' + email]; // never per email alone, so nobody can lock someone out from elsewhere
    if (limited(keys)) return send(res, 429, { error: 'Too many attempts. Wait 15 minutes and try again.' });
    const u = (await q('select id, email, pass from users where email = $1', [email])).rows[0];
    if (!u || typeof b.password !== 'string' || !(await checkPassword(b.password, u.pass))) {
      failed(keys);
      return send(res, 401, { error: 'That email and password don’t match.' });
    }
    if (b.invite) await team.join(b.invite, u.id).catch(() => null);
    fails.delete('ipe:' + ip + '|' + email);
    await newSession(req, res, u.id);
    return send(res, 200, { user: { id: u.id, email: u.email } });
  }

  /* Password reset with a one-time link the team owner makes (Daybook sends no email). */
  if (p === '/api/reset' && req.method === 'GET') {
    const t = String(url.searchParams.get('token') || '');
    const r = t.length >= 20 && t.length <= 100 ? (await q('select u.email from password_resets r join users u on u.id = r.user_id where r.token_hash = $1 and not r.used and r.expires_at > now()', [sha(t)])).rows[0] : null;
    return send(res, r ? 200 : 404, r ? { email: r.email } : { error: 'This reset link has expired or was already used. Ask your team owner for a new one.' });
  }
  if (p === '/api/reset' && req.method === 'POST') {
    const b = await readJson(req, 5000);
    if (limited(['ip:' + ip])) return send(res, 429, { error: 'Too many attempts. Wait 15 minutes and try again.' });
    if (typeof b.password !== 'string' || b.password.length < 8 || b.password.length > 200) return send(res, 400, { error: 'Choose a password of at least 8 characters.' });
    const t = String(b.token || '');
    const r = t.length >= 20 && t.length <= 100 ? (await q('update password_resets set used = true where token_hash = $1 and not used and expires_at > now() returning user_id', [sha(t)])).rows[0] : null;
    if (!r) { failed(['ip:' + ip]); return send(res, 404, { error: 'This reset link has expired or was already used. Ask your team owner for a new one.' }); }
    await q('update users set pass = $1 where id = $2', [await hashPassword(b.password), r.user_id]);
    await q('delete from sessions where user_id = $1', [r.user_id]); // sign out every device
    const u = (await q('select id, email, name from users where id = $1', [r.user_id])).rows[0];
    await newSession(req, res, u.id);
    return send(res, 200, { user: u });
  }

  const user = await currentUser(req);
  if (await team.handle(req, res, url, user)) return;
  if (p === '/api/me') {
    if (user) return send(res, 200, { user });
    const count = (await q('select count(*)::int as n from users')).rows[0].n;
    return send(res, 401, { error: 'Not signed in', canSignup: count === 0 || openSignup() });
  }
  if (!user) return send(res, 401, { error: 'Not signed in' });

  if (p === '/api/me/password' && req.method === 'POST') {
    if (!user) return send(res, 401, { error: 'Sign in first' });
    const b = await readJson(req, 5000);
    const k = ['ipe:' + ip + '|' + user.email];
    if (limited(k)) return send(res, 429, { error: 'Too many attempts. Wait 15 minutes and try again.' });
    const row = (await q('select pass from users where id = $1', [user.id])).rows[0];
    if (typeof b.current !== 'string' || !(await checkPassword(b.current, row.pass))) { failed(k); return send(res, 403, { error: 'Your current password isn’t right.' }); }
    if (typeof b.password !== 'string' || b.password.length < 8 || b.password.length > 200) return send(res, 400, { error: 'Choose a new password of at least 8 characters.' });
    await q('update users set pass = $1 where id = $2', [await hashPassword(b.password), user.id]);
    const cur = sha(cookies(req).db_s || '');
    await q('delete from sessions where user_id = $1 and token_hash <> $2', [user.id, cur]); // other devices sign in again
    return send(res, 200, { ok: true });
  }
  if (p === '/api/logout' && req.method === 'POST') {
    const t = cookies(req).db_s;
    if (t) await q('delete from sessions where token_hash = $1', [sha(t)]);
    setSession(req, res, '');
    return send(res, 200, { ok: true });
  }
  if (p === '/api/sync' && req.method === 'GET') {
    const since = Math.max(0, parseInt(url.searchParams.get('since') || '0', 10) || 0);
    const rows = (await q('select coll as c, id, data, deleted, rev from items where user_id = $1 and rev > $2 order by rev limit 5000', [user.id, since])).rows;
    const max = rows.length ? Number(rows[rows.length - 1].rev) : since;
    return send(res, 200, { rev: max, more: rows.length === 5000, rows: rows.map((r) => ({ c: r.c, id: r.id, data: r.data, deleted: r.deleted })) });
  }
  if (p === '/api/ops' && req.method === 'POST') {
    const b = await readJson(req);
    const ops = Array.isArray(b.ops) ? b.ops.slice(0, 500) : [];
    let rev = 0;
    const c = await pool.connect();
    try {
      await c.query('begin');
      for (const op of ops) {
        if (!op || !COLLS.has(op.c) || !validId(op.id)) continue;
        if (op.t === 'set' && op.data && typeof op.data === 'object' && !Array.isArray(op.data)) {
          if (JSON.stringify(op.data).length > 200000) continue;
          const r = await c.query(`insert into items (user_id, coll, id, data, deleted) values ($1, $2, $3, $4, false)
            on conflict (user_id, coll, id) do update set data = excluded.data, deleted = false, rev = nextval('rev_seq'), updated_at = now() returning rev`,
            [user.id, op.c, op.id, op.data]);
          rev = Math.max(rev, Number(r.rows[0].rev));
        } else if (op.t === 'del') {
          const r = await c.query(`insert into items (user_id, coll, id, data, deleted) values ($1, $2, $3, null, true)
            on conflict (user_id, coll, id) do update set data = null, deleted = true, rev = nextval('rev_seq'), updated_at = now() returning rev`,
            [user.id, op.c, op.id]);
          rev = Math.max(rev, Number(r.rows[0].rev));
        }
      }
      await c.query('commit');
    } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
    if (rev) notify(user.id, rev);
    return send(res, 200, { rev, applied: ops.length });
  }
  if (p === '/api/events' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 5000\n\n');
    if (!streams.has(user.id)) streams.set(user.id, new Set());
    streams.get(user.id).add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clearInterval(ping); const s = streams.get(user.id); if (s) s.delete(res); });
    return;
  }
  if (p === '/api/push/key' && req.method === 'GET') return send(res, 200, { publicKey: (await vapidKeys()).publicKey });
  if (p === '/api/push/subscribe' && req.method === 'POST') {
    const b = await readJson(req, 20000);
    const s = b.sub || {};
    if (typeof s.endpoint !== 'string' || !/^https:\/\//.test(s.endpoint) || s.endpoint.length > 1000 || !s.keys || typeof s.keys.p256dh !== 'string' || typeof s.keys.auth !== 'string')
      return send(res, 400, { error: 'Not a push subscription' });
    const tz = typeof b.tz === 'string' && b.tz.length < 64 ? b.tz : 'UTC';
    await q(`insert into push_subs (endpoint, user_id, sub, tz, ua) values ($1, $2, $3, $4, $5)
             on conflict (endpoint) do update set user_id = excluded.user_id, sub = excluded.sub, tz = excluded.tz, ua = excluded.ua, updated_at = now()`,
      [s.endpoint, user.id, { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } }, tz, String(b.ua || '').slice(0, 200)]);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/push/unsubscribe' && req.method === 'POST') {
    const b = await readJson(req, 5000);
    await q('delete from push_subs where endpoint = $1 and user_id = $2', [String(b.endpoint || ''), user.id]);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/push/test' && req.method === 'POST') {
    const b = await readJson(req, 2000);
    const subs = (await q('select endpoint, sub from push_subs where user_id = $1', [user.id])).rows;
    const sent = await sendTo(subs, { title: 'Daybook', body: b.lang === 'fr' ? 'Test : les notifications fonctionnent sur cet appareil.' : 'Test: notifications work on this device.', tag: 'daybook-test', url: './#today' });
    return send(res, 200, { sent });
  }
  if (p === '/api/ai/status' && req.method === 'GET') return send(res, 200, { enabled: ai.enabled() });
  if (p === '/api/ai' && req.method === 'POST') {
    if (!ai.enabled()) return send(res, 503, { error: 'AI is off. Add ANTHROPIC_API_KEY in Render to turn it on.' });
    const b = await readJson(req, 100000);
    const action = String(b.action || '');
    if (!Object.prototype.hasOwnProperty.call(ai.ACTIONS, action)) return send(res, 400, { error: 'Unknown AI action' });
    if (aiLimited(user.id)) return send(res, 429, { error: 'That’s a lot of AI requests for one hour. Try again a little later.' });
    const args = {
      text: typeof b.text === 'string' ? b.text : '', title: typeof b.title === 'string' ? b.title : '',
      question: typeof b.question === 'string' ? b.question : '',
      today: typeof b.today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.today) ? b.today : new Date().toISOString().slice(0, 10),
      lang: b.lang === 'fr' || b.lang === 'en' ? b.lang : '',
      projects: Array.isArray(b.projects) ? b.projects.filter((x) => typeof x === 'string').slice(0, 100).map((x) => x.slice(0, 60)) : [],
      ids: Array.isArray(b.ids) ? b.ids.filter((x) => typeof x === 'string').slice(0, 1000).map((x) => x.slice(0, 100)) : [],
      people: Array.isArray(b.people) ? b.people.filter((x) => typeof x === 'string').slice(0, 50).map((x) => x.slice(0, 60)) : [],
    };
    if (action === 'roadmap' && !args.text.trim()) return send(res, 400, { error: 'There’s no project to plan yet.' });
    if (action === 'assist' && !args.question.trim()) return send(res, 400, { error: 'Type or say what you need first.' });
    if (action !== 'ask' && action !== 'assist' && action !== 'roadmap' && !args.text.trim()) return send(res, 400, { error: 'There’s no text to work with yet.' });
    if (action === 'ask') {
      if (!args.question.trim()) return send(res, 400, { error: 'Type a question first.' });
      const rows = (await q("select coll, id, data from items where user_id = $1 and not deleted and coll in ('notes','projects')", [user.id])).rows;
      const notes = rows.filter((r) => r.coll === 'notes').map((r) => Object.assign({}, r.data, { id: r.id }))
        .sort((x, y) => (y.upd || y.created || 0) - (x.upd || x.created || 0));
      const projects = rows.filter((r) => r.coll === 'projects').map((r) => Object.assign({}, r.data, { id: r.id }));
      Object.assign(args, ai.notesContext(notes, projects));
    }
    try { return send(res, 200, await ai.run(action, args)); } catch (e) {
      if (e.code) return send(res, e.code, { error: e.message });
      throw e;
    }
  }
  return send(res, 404, { error: 'Not found' });
}

const server = http.createServer(async (req, res) => {
  base(res);
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/healthz') { await q('select 1'); res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    serveStatic(req, res, url.pathname);
  } catch (e) {
    if (e.code === 413 || e.code === 400) return send(res, e.code, { error: e.message });
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: 'Something went wrong on the server. Your changes are kept and will retry.' });
  }
});

if (require.main === module) {
  migrate().then(() => {
    server.listen(PORT, () => console.log('Daybook on port ' + PORT + '. AI key: ' + ai.keyShape()));
    const every = Number(process.env.REMINDER_INTERVAL_MS) || 60000;
    setInterval(() => runReminders().catch((e) => console.error('reminders', e.message)), every);
  }).catch((e) => { console.error('Could not start:', e.message); process.exit(1); });
}
module.exports = { server, migrate, runReminders, pool };
