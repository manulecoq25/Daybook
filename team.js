'use strict';
/* Daybook for teams: one workspace per team, invite links, channels, direct and group messages,
   shared files and 30-second voice notes, and shared projects/tasks/docs that sync like personal ones.
   Files live in Postgres (10 MB each); voice notes are at most 30 seconds. */
const crypto = require('crypto');

const MAX_FILE = 10 * 1024 * 1024;
const MAX_VOICE = 1.5 * 1024 * 1024;
const TEAM_COLLS = new Set(['tasks', 'projects', 'notes']);
const INLINE = /^(image\/(png|jpeg|gif|webp)|audio\/[a-z0-9.+-]+|video\/(mp4|webm|quicktime)|application\/pdf)$/;
const isUuid = (s) => typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const clean = (s, n) => (typeof s === 'string' ? s : '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, n);

const SCHEMA = `
  alter table users add column if not exists name text not null default '';
  create table if not exists teams (id uuid primary key default gen_random_uuid(), name text not null, created_at timestamptz not null default now());
  create table if not exists team_members (team_id uuid not null references teams(id) on delete cascade, user_id uuid not null references users(id) on delete cascade, role text not null default 'member', joined_at timestamptz not null default now(), primary key (team_id, user_id));
  drop index if exists team_members_one;
  create index if not exists team_members_user on team_members (user_id);
  create table if not exists invites (token_hash text primary key, team_id uuid not null references teams(id) on delete cascade, created_by uuid, expires_at timestamptz not null, uses_left int not null default 20);
  create table if not exists channels (id uuid primary key default gen_random_uuid(), team_id uuid not null references teams(id) on delete cascade, kind text not null, name text not null default '', topic text not null default '', proj text not null default '', created_by uuid, created_at timestamptz not null default now(), archived boolean not null default false, dm_key text unique);
  create table if not exists channel_members (channel_id uuid not null references channels(id) on delete cascade, user_id uuid not null references users(id) on delete cascade, last_read bigint not null default 0, primary key (channel_id, user_id));
  create table if not exists files (id uuid primary key default gen_random_uuid(), team_id uuid not null references teams(id) on delete cascade, channel_id uuid, user_id uuid, name text not null, mime text not null, size int not null, dur real, data bytea not null, created_at timestamptz not null default now());
  create table if not exists messages (id bigserial primary key, channel_id uuid not null references channels(id) on delete cascade, user_id uuid references users(id) on delete set null, body text not null default '', file_id uuid references files(id) on delete set null, meta jsonb, created_at timestamptz not null default now(), edited_at timestamptz, deleted boolean not null default false);
  create index if not exists messages_ch on messages (channel_id, id);
  create table if not exists comments (id bigserial primary key, team_id uuid references teams(id) on delete cascade, user_id uuid not null references users(id) on delete cascade, target text not null, kind text not null default 'note', body text not null default '', created_at timestamptz not null default now(), deleted boolean not null default false);
  create index if not exists comments_team_target on comments (team_id, target);
  create index if not exists comments_user_target on comments (user_id, target);
  create table if not exists team_items (team_id uuid not null references teams(id) on delete cascade, coll text not null, id text not null, data jsonb, deleted boolean not null default false, rev bigint not null default nextval('rev_seq'), updated_by uuid, updated_at timestamptz not null default now(), primary key (team_id, coll, id));
  create index if not exists team_items_rev on team_items (team_id, rev);
`;

module.exports = function makeTeam({ q, pool, readJson, send, emit, pushTo }) {
  // Several teams per person. A request names its team (/api/t/<team>/…); without one, the first team joined is used.
  const teamsOf = async (uid) => (await q('select t.id, t.name, m.role from team_members m join teams t on t.id = m.team_id where m.user_id = $1 order by m.joined_at, t.id', [uid])).rows;
  const teamFor = async (uid, tid) => (tid
    ? (await q('select t.id, t.name, m.role from team_members m join teams t on t.id = m.team_id where m.user_id = $1 and m.team_id = $2', [uid, tid])).rows[0]
    : (await teamsOf(uid))[0]) || null;
  const isMember = async (tid, uid) => (await q('select 1 from team_members where team_id = $1 and user_id = $2', [tid, uid])).rows.length > 0;
  // For now only the person who runs this Daybook (the first account) creates teams.
  const canCreate = async (uid) => ((await q('select id from users order by created_at, id limit 1')).rows[0] || {}).id === uid;
  const memberIds = async (tid) => (await q('select user_id from team_members where team_id = $1', [tid])).rows.map((r) => r.user_id);
  const members = async (tid) => (await q(`select u.id, u.name, u.email, m.role from team_members m join users u on u.id = m.user_id
    where m.team_id = $1 order by m.joined_at`, [tid])).rows;
  async function channel(uid, tid, id) {
    if (!isUuid(id)) return null;
    return (await q(`select c.* from channels c where c.id = $1 and c.team_id = $2 and (c.kind = 'channel'
      or exists (select 1 from channel_members x where x.channel_id = c.id and x.user_id = $3))`, [id, tid, uid])).rows[0] || null;
  }
  async function audience(ch) {
    if (ch.kind === 'channel') return memberIds(ch.team_id);
    return (await q('select user_id from channel_members where channel_id = $1', [ch.id])).rows.map((r) => r.user_id);
  }
  async function newChannel(tid, uid, kind, name, extra = {}) {
    return (await q(`insert into channels (team_id, kind, name, topic, proj, created_by, dm_key) values ($1,$2,$3,$4,$5,$6,$7)
      on conflict (dm_key) do update set archived = false returning *`,
    [tid, kind, name, extra.topic || '', extra.proj || '', uid, extra.dm_key || null])).rows[0];
  }

  /* Invites: a link with a random token, valid 7 days or 20 joins. */
  async function inviteTeam(token) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
    return (await q('select i.team_id, t.name from invites i join teams t on t.id = i.team_id where token_hash = $1 and expires_at > now() and uses_left > 0', [sha(token)])).rows[0] || null;
  }
  async function join(token, uid) {
    const inv = await inviteTeam(token);
    if (!inv) return null;
    if (await isMember(inv.team_id, uid)) return 'already';
    await q('update invites set uses_left = uses_left - 1 where token_hash = $1', [sha(token)]);
    await q("insert into team_members (team_id, user_id, role) values ($1, $2, 'member') on conflict do nothing", [inv.team_id, uid]);
    for (const u of await memberIds(inv.team_id)) emit(u, 'chat', { teams: 1, team: inv.team_id });
    return inv;
  }

  function readRaw(req, limit) {
    return new Promise((resolve, reject) => {
      let size = 0, big = false; const chunks = [];
      req.on('data', (c) => { size += c.length; if (size > limit) big = true; else chunks.push(c); if (size > 3 * limit) req.destroy(); });
      req.on('end', () => (big ? reject(Object.assign(new Error('That file is larger than 10 MB.'), { code: 413 })) : resolve(Buffer.concat(chunks))));
      req.on('error', reject);
    });
  }

  async function notifyMessage(ch, sender, msg, fileKind) {
    const ids = (await audience(ch)).filter((u) => u !== sender.id);
    for (const u of ids) emit(u, 'chat', { team: ch.team_id, ch: ch.id, id: msg.id });
    // Push: everyone in a direct or group conversation; in channels, only people @mentioned (or @all).
    let to = ids;
    if (ch.kind === 'channel') {
      const text = msg.body.toLowerCase();
      if (!/@(all|tous|everyone|channel)\b/.test(text)) {
        const ms = await members(ch.team_id);
        to = ms.filter((m) => ids.includes(m.id) && m.name && new RegExp('@' + m.name.split(/\s+/)[0].toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'u').test(text)).map((m) => m.id);
      }
    }
    if (!to.length) return;
    const where = ch.kind === 'channel' ? ` · #${ch.name}` : ch.kind === 'group' ? ` · ${ch.name}` : '';
    const body = msg.body ? msg.body.slice(0, 180) : fileKind === 'voice' ? '🎤 Voice note' : '📎 File';
    pushTo(to, { title: (sender.name || sender.email.split('@')[0]) + where, body, tag: 'chat-' + ch.id, url: './#team/' + ch.team_id + '/' + ch.id }).catch((e) => console.error('chat push', e.message));
  }

  const msgSql = `select m.id, m.user_id as "by", m.body, m.meta, m.created_at as at, m.edited_at as edited, m.deleted,
    f.id as fid, f.name as fname, f.mime, f.size, f.dur from messages m left join files f on f.id = m.file_id`;
  const shape = (r) => ({ id: Number(r.id), by: r.by, body: r.deleted ? '' : r.body, meta: r.deleted ? null : r.meta, at: r.at, edited: !!r.edited, deleted: r.deleted,
    file: r.fid && !r.deleted ? { id: r.fid, name: r.fname, mime: r.mime, size: r.size, dur: r.dur } : null });

  async function serveFile(req, res, id, user) {
    const f = (await q(`select f.id, f.name, f.mime, f.size, f.channel_id, f.team_id, f.data from files f
      where f.id = $1 and f.team_id in (select team_id from team_members where user_id = $2)`, [id, user.id])).rows[0];
    if (!f || (f.channel_id && !(await channel(user.id, f.team_id, f.channel_id)))) return send(res, 404, { error: 'File not found' });
    const inline = INLINE.test(f.mime);
    const headers = {
      'Content-Type': inline ? f.mime : 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=86400',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self'; media-src 'self'", 'X-Content-Type-Options': 'nosniff',
    };
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (range && (range[1] || range[2])) {
      let start = range[1] ? Number(range[1]) : f.data.length - Number(range[2]);
      let end = range[1] && range[2] ? Number(range[2]) : f.data.length - 1;
      start = Math.max(0, start); end = Math.min(end, f.data.length - 1);
      if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${f.data.length}` }); res.end(); return; }
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${f.data.length}`, 'Content-Length': end - start + 1 });
      res.end(f.data.subarray(start, end + 1)); return;
    }
    res.writeHead(200, { ...headers, 'Content-Length': f.data.length });
    res.end(f.data);
  }

  async function handle(req, res, url, user) {
    let p = url.pathname, tsel = null;
    const tp = p.match(/^\/api\/t\/([0-9a-f-]{36})(\/.*)$/i);
    if (tp) { tsel = tp[1].toLowerCase(); p = '/api' + tp[2]; }
    if (p === '/api/invite' && req.method === 'GET') {
      const inv = await inviteTeam(url.searchParams.get('token') || '');
      return send(res, inv ? 200 : 404, inv ? { team: inv.name } : { error: 'This invitation has expired or was used up. Ask for a new link.' }), true;
    }
    if (!user) return false;
    if (p === '/api/me/name' && req.method === 'POST') {
      const b = await readJson(req, 2000); const name = clean(b.name, 60);
      if (!name) return send(res, 400, { error: 'Type your name.' }), true;
      await q('update users set name = $1 where id = $2', [name, user.id]);
      return send(res, 200, { ok: true, name }), true;
    }
    if (p === '/api/teams' && req.method === 'GET') {
      const ts = await teamsOf(user.id), ids = ts.map((t) => t.id);
      const me = (await q('select name from users where id = $1', [user.id])).rows[0];
      const un = ids.length ? (await q(`select c.team_id, coalesce(sum((select count(*) from messages m where m.channel_id = c.id and m.id > coalesce(cm.last_read, 0)
          and m.user_id is distinct from $1 and not m.deleted)), 0)::int as unread
        from channels c left join channel_members cm on cm.channel_id = c.id and cm.user_id = $1
        where c.team_id = any($2::uuid[]) and not c.archived and (c.kind = 'channel' or cm.user_id is not null) group by c.team_id`, [user.id, ids])).rows : [];
      const ms = ids.length ? (await q(`select tm.team_id, u.id, u.name, u.email, tm.role from team_members tm join users u on u.id = tm.user_id
        where tm.team_id = any($1::uuid[]) order by tm.joined_at`, [ids])).rows : [];
      return send(res, 200, { me: { id: user.id, name: me.name, email: user.email }, canCreate: await canCreate(user.id),
        teams: ts.map((t) => ({ id: t.id, name: t.name, role: t.role, unread: (un.find((x) => x.team_id === t.id) || {}).unread || 0,
          members: ms.filter((m) => m.team_id === t.id).map((m) => ({ id: m.id, name: m.name, email: m.email, role: m.role })) })) }), true;
    }
    if (p === '/api/team' && req.method === 'GET') {
      const t = await teamFor(user.id, tsel);
      if (tsel && !t) return send(res, 403, { error: 'You’re not in this team.' }), true;
      const me = (await q('select name from users where id = $1', [user.id])).rows[0];
      return send(res, 200, { team: t ? { id: t.id, name: t.name } : null, me: { id: user.id, name: me.name, email: user.email, role: t ? t.role : '' }, members: t ? await members(t.id) : [], canCreate: await canCreate(user.id) }), true;
    }
    if (p === '/api/team' && req.method === 'POST') {
      const b = await readJson(req, 2000); const name = clean(b.name, 60);
      if (!name) return send(res, 400, { error: 'Give your team a name.' }), true;
      if (!(await canCreate(user.id))) return send(res, 403, { error: 'Only the person who runs this Daybook can create teams for now.' }), true;
      const t = (await q('insert into teams (name) values ($1) returning id, name', [name])).rows[0];
      await q("insert into team_members (team_id, user_id, role) values ($1, $2, 'owner')", [t.id, user.id]);
      if (clean(b.me, 60)) await q('update users set name = $1 where id = $2', [clean(b.me, 60), user.id]);
      const general = await newChannel(t.id, user.id, 'channel', b.lang === 'fr' ? 'general' : 'general', { topic: '' });
      await q("insert into messages (channel_id, user_id, body, meta) values ($1, $2, '', $3)", [general.id, user.id, { sys: 'created' }]);
      return send(res, 200, { team: t }), true;
    }
    if (p === '/api/team/join' && req.method === 'POST') {
      const b = await readJson(req, 2000); const r = await join(b.invite, user.id);
      if (!r) return send(res, 404, { error: 'This invitation has expired or was used up. Ask for a new link.' }), true;
      if (r === 'already') return send(res, 409, { error: 'You are already in this team.' }), true;
      return send(res, 200, { team: r.name, id: r.team_id }), true;
    }

    /* ---------- comments on tasks and milestones (status updates and roadblocks) ----------
       target is "task:<task id>" or "mile:<project id>:<milestone id>". A team's comments are seen by its members;
       comments on personal tasks and milestones (no team) are private notes for their owner. */
    if (p === '/api/comments' || p.startsWith('/api/comments/')) {
      const post = req.method === 'POST', b = post ? await readJson(req, 8000) : {};
      const u = new URL(req.url, 'http://x');
      if (p === '/api/comments/counts' && !post) {
        const r = await q(`select coalesce(team_id::text, '') as team, target, count(*) filter (where kind = 'note' or body <> '')::int as n, max(created_at) as last,
            (array_agg(kind order by id desc) filter (where kind in ('block', 'clear')))[1] as state
          from comments where not deleted and (team_id in (select team_id from team_members where user_id = $1) or (team_id is null and user_id = $1)) group by 1, 2`, [user.id]);
        return send(res, 200, { counts: r.rows.map((x) => ({ team: x.team, target: x.target, n: x.n, last: x.last, blocked: x.state === 'block' })) }), true;
      }
      const tid = post ? b.team : u.searchParams.get('team');
      if (tid && !(isUuid(tid) && (await isMember(tid, user.id)))) return send(res, 403, { error: 'You’re not in this team.' }), true;
      const scope = tid ? ['team_id = $1', tid] : ['team_id is null and user_id = $1', user.id];
      if (p === '/api/comments/delete' && post) {
        const r = (await q(`update comments set deleted = true, body = '' where id = $2 and user_id = $3 and ${scope[0]} returning target`, [scope[1], Number(b.id) || 0, user.id])).rows[0];
        if (!r) return send(res, 404, { error: 'Comment not found.' }), true;
        const aud = tid ? (await members(tid)).map((m) => m.id) : [user.id];
        for (const x of aud) emit(x, 'cmt', { team: tid || '', target: r.target });
        return send(res, 200, { ok: true }), true;
      }
      const target = clean(post ? b.target : u.searchParams.get('target'), 200);
      if (!/^(task:[\w.:-]{1,80}|mile:[\w.-]{1,80}:[\w.-]{1,80})$/.test(target)) return send(res, 400, { error: 'Unknown task or milestone.' }), true;
      if (p === '/api/comments' && !post) {
        const r = await q(`select id, user_id as "by", kind, body, created_at as at, deleted from comments where ${scope[0]} and target = $2 order by id limit 500`, [scope[1], target]);
        return send(res, 200, { comments: r.rows.map((x) => ({ ...x, id: Number(x.id) })) }), true;
      }
      if (p === '/api/comments' && post) {
        const kind = ['note', 'block', 'clear'].includes(b.kind) ? b.kind : 'note';
        const body = (typeof b.body === 'string' ? b.body : '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, 2000);
        if (!body && kind !== 'clear') return send(res, 400, { error: 'Write something first.' }), true;
        const c = (await q(`insert into comments (team_id, user_id, target, kind, body) values ($1, $2, $3, $4, $5) returning id, user_id as "by", kind, body, created_at as at, deleted`,
          [tid || null, user.id, target, kind, body])).rows[0];
        const ms = tid ? await members(tid) : [];
        const aud = tid ? ms.map((m) => m.id) : [user.id];
        for (const x of aud) emit(x, 'cmt', { team: tid || '', target });
        if (tid) {
          const ids = Array.isArray(b.notify) ? b.notify : [];
          const to = [...new Set(ids)].filter((x) => x !== user.id && aud.includes(x));
          const me = ms.find((m) => m.id === user.id) || {};
          const who = me.name || String(me.email || '').split('@')[0] || 'Someone';
          const title = clean(b.title, 80);
          const label = kind === 'block' ? '⛔ Roadblock: ' : kind === 'clear' ? '✅ Resolved: ' : '';
          if (to.length) pushTo(to, { title: `${who}${title ? ' · ' + title : ''}`, body: (label + (body || '')).slice(0, 180) || '✅ Resolved', tag: 'cmt-' + target, url: './#c/' + tid + '/' + target })
            .catch((e) => console.error('comment push', e.message));
        }
        return send(res, 200, { comment: { ...c, id: Number(c.id) } }), true;
      }
      return send(res, 404, { error: 'Not found' }), true;
    }

    if (!p.startsWith('/api/team/') && !p.startsWith('/api/chat/') && !p.startsWith('/api/files')) return false;
    // Downloading a file only needs membership of the file's team (and of its conversation), whichever team is open.
    const fd = p.match(/^\/api\/files\/([0-9a-f-]{36})$/i);
    if (fd && req.method === 'GET') return serveFile(req, res, fd[1], user), true;
    const team = await teamFor(user.id, tsel);
    if (!team) return send(res, 403, { error: tsel ? 'You’re not in this team.' : 'Join or create a team first.' }), true;
    const owner = team.role === 'owner';

    if (p === '/api/team/invite' && req.method === 'POST') {
      if (!owner) return send(res, 403, { error: 'Only the team owner can invite people.' }), true;
      const token = crypto.randomBytes(24).toString('base64url');
      await q("insert into invites (token_hash, team_id, created_by, expires_at) values ($1, $2, $3, now() + interval '7 days')", [sha(token), team.id, user.id]);
      return send(res, 200, { token, days: 7, uses: 20 }), true;
    }
    if (p === '/api/team/reset-link' && req.method === 'POST') {
      const b = await readJson(req, 2000);
      if (!owner) return send(res, 403, { error: 'Only the team owner can make a password reset link.' }), true;
      const m = isUuid(b.user) ? (await q('select u.email from team_members tm join users u on u.id = tm.user_id where tm.team_id = $1 and tm.user_id = $2', [team.id, b.user])).rows[0] : null;
      if (!m) return send(res, 404, { error: 'That person isn’t in your team.' }), true;
      const token = crypto.randomBytes(24).toString('base64url');
      await q('update password_resets set used = true where user_id = $1 and not used', [b.user]); // one live link per person
      await q("insert into password_resets (token_hash, user_id, created_by, expires_at) values ($1, $2, $3, now() + interval '24 hours')", [sha(token), b.user, user.id]);
      return send(res, 200, { token, email: m.email, hours: 24 }), true;
    }
    if (p === '/api/team/rename' && req.method === 'POST') {
      const b = await readJson(req, 2000); const name = clean(b.name, 60);
      if (!owner || !name) return send(res, owner ? 400 : 403, { error: owner ? 'Give your team a name.' : 'Only the team owner can rename the team.' }), true;
      await q('update teams set name = $1 where id = $2', [name, team.id]);
      return send(res, 200, { ok: true }), true;
    }
    if (p === '/api/team/remove' && req.method === 'POST') {
      const b = await readJson(req, 2000);
      if (!owner || !isUuid(b.user) || b.user === user.id) return send(res, 403, { error: 'Only the owner can remove someone else.' }), true;
      await q('delete from channel_members where user_id = $1 and channel_id in (select id from channels where team_id = $2)', [b.user, team.id]);
      await q('delete from team_members where team_id = $1 and user_id = $2', [team.id, b.user]);
      emit(b.user, 'chat', { teams: 1, team: team.id });
      return send(res, 200, { ok: true }), true;
    }

    /* shared projects, tasks and docs: the same sync protocol as personal items */
    if (p === '/api/team/sync' && req.method === 'GET') {
      const since = Math.max(0, parseInt(url.searchParams.get('since') || '0', 10) || 0);
      const rows = (await q('select coll as c, id, data, deleted, rev from team_items where team_id = $1 and rev > $2 order by rev limit 5000', [team.id, since])).rows;
      const max = rows.length ? Number(rows[rows.length - 1].rev) : since;
      return send(res, 200, { rev: max, more: rows.length === 5000, rows: rows.map((r) => ({ c: r.c, id: r.id, data: r.data, deleted: r.deleted })) }), true;
    }
    if (p === '/api/team/ops' && req.method === 'POST') {
      const b = await readJson(req);
      const ops = Array.isArray(b.ops) ? b.ops.slice(0, 500) : [];
      let rev = 0;
      const c = await pool.connect();
      try {
        await c.query('begin');
        for (const op of ops) {
          if (!op || !TEAM_COLLS.has(op.c) || typeof op.id !== 'string' || !op.id || op.id.length > 100 || op.id.includes('/')) continue;
          if (op.t === 'set' && op.data && typeof op.data === 'object' && !Array.isArray(op.data)) {
            if (JSON.stringify(op.data).length > 200000) continue;
            const r = await c.query(`insert into team_items (team_id, coll, id, data, deleted, updated_by) values ($1,$2,$3,$4,false,$5)
              on conflict (team_id, coll, id) do update set data = excluded.data, deleted = false, rev = nextval('rev_seq'), updated_by = excluded.updated_by, updated_at = now() returning rev`,
            [team.id, op.c, op.id, op.data, user.id]);
            rev = Math.max(rev, Number(r.rows[0].rev));
          } else if (op.t === 'del') {
            const r = await c.query(`insert into team_items (team_id, coll, id, data, deleted, updated_by) values ($1,$2,$3,null,true,$4)
              on conflict (team_id, coll, id) do update set data = null, deleted = true, rev = nextval('rev_seq'), updated_by = excluded.updated_by, updated_at = now() returning rev`,
            [team.id, op.c, op.id, user.id]);
            rev = Math.max(rev, Number(r.rows[0].rev));
          }
        }
        await c.query('commit');
      } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
      if (rev) for (const u of await memberIds(team.id)) emit(u, 'team', { team: team.id, rev });
      // Tell people when a task is newly assigned to them.
      for (const op of ops) {
        if (op && op.t === 'set' && op.c === 'tasks' && op.data && isUuid(op.data.who) && op.data.who !== user.id && op.data.whoBy === user.id && op.data.whoAt > Date.now() - 60000) {
          const me = (await q('select name, email from users where id = $1', [user.id])).rows[0];
          pushTo([op.data.who], { title: (me.name || me.email.split('@')[0]) + ' → you', body: String(op.data.title || '').slice(0, 180), tag: 'task-' + op.id, url: './#today' }).catch(() => {});
        }
      }
      return send(res, 200, { rev, applied: ops.length }), true;
    }

    /* channels and messages */
    if (p === '/api/chat/channels' && req.method === 'GET') {
      const rows = (await q(`select c.id, c.kind, c.name, c.topic, c.proj, c.archived, coalesce(cm.last_read, 0) as last_read,
          (select max(id) from messages m where m.channel_id = c.id) as last_id,
          (select count(*)::int from messages m where m.channel_id = c.id and m.id > coalesce(cm.last_read, 0) and m.user_id is distinct from $2 and not m.deleted) as unread,
          (select coalesce(array_agg(user_id), '{}') from channel_members x where x.channel_id = c.id) as members
        from channels c left join channel_members cm on cm.channel_id = c.id and cm.user_id = $2
        where c.team_id = $1 and (c.kind = 'channel' or cm.user_id is not null)`, [team.id, user.id])).rows;
      const lastIds = rows.map((r) => r.last_id).filter(Boolean);
      const last = new Map((await q(msgSql + ' where m.id = any($1::bigint[])', [lastIds])).rows.map((r) => [Number(r.id), shape(r)]));
      return send(res, 200, { channels: rows.map((r) => ({ id: r.id, kind: r.kind, name: r.name, topic: r.topic, proj: r.proj, archived: r.archived,
        unread: r.unread, members: r.kind === 'channel' ? [] : r.members, last: r.last_id ? last.get(Number(r.last_id)) || null : null })) }), true;
    }
    if (p === '/api/chat/channels' && req.method === 'POST') {
      const b = await readJson(req, 20000);
      const kind = ['channel', 'group', 'dm'].includes(b.kind) ? b.kind : '';
      const valid = new Set(await memberIds(team.id));
      const who = [...new Set((Array.isArray(b.members) ? b.members : []).filter((x) => valid.has(x)).concat(user.id))];
      if (!kind) return send(res, 400, { error: 'Unknown kind of conversation' }), true;
      let ch;
      if (kind === 'channel') {
        const name = clean(b.name, 40).toLowerCase().replace(/^#/, '').replace(/\s+/g, '-');
        if (!name) return send(res, 400, { error: 'Give the channel a name.' }), true;
        ch = await newChannel(team.id, user.id, 'channel', name, { topic: clean(b.topic, 200), proj: clean(b.proj, 100) });
      } else {
        if (who.length < 2) return send(res, 400, { error: 'Pick at least one person.' }), true;
        if (kind === 'dm' && who.length !== 2) return send(res, 400, { error: 'A direct message is between two people.' }), true;
        const key = kind === 'dm' ? 'dm:' + who.slice().sort().join(':') : null;
        ch = await newChannel(team.id, user.id, kind, kind === 'group' ? clean(b.name, 60) : '', { dm_key: key, topic: clean(b.topic, 200) });
        for (const u of who) await q('insert into channel_members (channel_id, user_id) values ($1, $2) on conflict do nothing', [ch.id, u]);
      }
      for (const u of kind === 'channel' ? valid : who) emit(u, 'chat', { ch: ch.id, created: 1 });
      return send(res, 200, { channel: { id: ch.id, kind: ch.kind, name: ch.name, topic: ch.topic, proj: ch.proj } }), true;
    }
    if (p === '/api/chat/channels/update' && req.method === 'POST') {
      const b = await readJson(req, 5000); const ch = await channel(user.id, team.id, b.id);
      if (!ch) return send(res, 404, { error: 'Conversation not found' }), true;
      const name = b.name !== undefined ? (ch.kind === 'channel' ? clean(b.name, 40).toLowerCase().replace(/^#/, '').replace(/\s+/g, '-') : clean(b.name, 60)) : ch.name;
      await q('update channels set name = $2, topic = $3, proj = $4, archived = $5 where id = $1',
        [ch.id, name || ch.name, b.topic !== undefined ? clean(b.topic, 200) : ch.topic, b.proj !== undefined ? clean(b.proj, 100) : ch.proj, b.archived !== undefined ? !!b.archived : ch.archived]);
      for (const u of await audience(ch)) emit(u, 'chat', { ch: ch.id, created: 1 });
      return send(res, 200, { ok: true }), true;
    }
    if (p === '/api/chat/messages' && req.method === 'GET') {
      const ch = await channel(user.id, team.id, url.searchParams.get('ch'));
      if (!ch) return send(res, 404, { error: 'Conversation not found' }), true;
      const before = Math.max(0, parseInt(url.searchParams.get('before') || '0', 10) || 0);
      const after = Math.max(0, parseInt(url.searchParams.get('after') || '0', 10) || 0);
      const rows = after
        ? (await q(msgSql + ' where m.channel_id = $1 and m.id > $2 order by m.id limit 200', [ch.id, after])).rows
        : (await q(msgSql + ' where m.channel_id = $1 and ($2::bigint = 0 or m.id < $2) order by m.id desc limit 60', [ch.id, before])).rows.reverse();
      return send(res, 200, { messages: rows.map(shape), more: !after && rows.length === 60 }), true;
    }
    if (p === '/api/chat/send' && req.method === 'POST') {
      const b = await readJson(req, 50000); const ch = await channel(user.id, team.id, b.ch);
      if (!ch) return send(res, 404, { error: 'Conversation not found' }), true;
      const body = typeof b.body === 'string' ? b.body.replace(/\u0000/g, '').slice(0, 4000) : '';
      let file = null;
      if (b.file) {
        file = isUuid(b.file) ? (await q('select id, mime, dur from files where id = $1 and team_id = $2 and user_id = $3', [b.file, team.id, user.id])).rows[0] : null;
        if (!file) return send(res, 400, { error: 'That file wasn’t found. Try attaching it again.' }), true;
        await q('update files set channel_id = $1 where id = $2', [ch.id, file.id]);
      }
      const meta = b.meta && typeof b.meta === 'object' && !Array.isArray(b.meta) && JSON.stringify(b.meta).length < 3000 ? b.meta : null;
      if (!body.trim() && !file && !meta) return send(res, 400, { error: 'Write something first.' }), true;
      const m = (await q('insert into messages (channel_id, user_id, body, file_id, meta) values ($1, $2, $3, $4, $5) returning id', [ch.id, user.id, body, file ? file.id : null, meta])).rows[0];
      await q('insert into channel_members (channel_id, user_id, last_read) values ($1, $2, $3) on conflict (channel_id, user_id) do update set last_read = greatest(channel_members.last_read, excluded.last_read)', [ch.id, user.id, m.id]);
      const me = (await q('select name, email from users where id = $1', [user.id])).rows[0];
      notifyMessage(ch, { id: user.id, ...me }, { id: Number(m.id), body }, file && file.dur != null ? 'voice' : 'file').catch((e) => console.error('chat notify', e.message));
      const row = (await q(msgSql + ' where m.id = $1', [m.id])).rows[0];
      return send(res, 200, { message: shape(row) }), true;
    }
    if ((p === '/api/chat/delete' || p === '/api/chat/edit') && req.method === 'POST') {
      const b = await readJson(req, 10000); const id = parseInt(b.id, 10);
      const m = id ? (await q('select m.id, m.channel_id from messages m join channels c on c.id = m.channel_id where m.id = $1 and m.user_id = $2 and c.team_id = $3', [id, user.id, team.id])).rows[0] : null;
      if (!m) return send(res, 404, { error: 'You can only change your own messages.' }), true;
      if (p === '/api/chat/delete') await q('update messages set deleted = true, body = \'\', meta = null where id = $1', [id]);
      else await q('update messages set body = $2, edited_at = now() where id = $1', [id, String(b.body || '').slice(0, 4000)]);
      const ch = (await q('select * from channels where id = $1', [m.channel_id])).rows[0];
      for (const u of await audience(ch)) emit(u, 'chat', { ch: ch.id, edit: id });
      return send(res, 200, { ok: true }), true;
    }
    if (p === '/api/chat/read' && req.method === 'POST') {
      const b = await readJson(req, 2000); const ch = await channel(user.id, team.id, b.ch);
      if (!ch) return send(res, 404, { error: 'Conversation not found' }), true;
      await q('insert into channel_members (channel_id, user_id, last_read) values ($1, $2, $3) on conflict (channel_id, user_id) do update set last_read = greatest(channel_members.last_read, excluded.last_read)', [ch.id, user.id, Math.max(0, parseInt(b.id, 10) || 0)]);
      return send(res, 200, { ok: true }), true;
    }
    if (p === '/api/chat/files' && req.method === 'GET') {
      const ch = await channel(user.id, team.id, url.searchParams.get('ch'));
      if (!ch) return send(res, 404, { error: 'Conversation not found' }), true;
      const rows = (await q(`select f.id, f.name, f.mime, f.size, f.dur, f.created_at as at, f.user_id as by from files f
        where f.channel_id = $1 and exists (select 1 from messages m where m.file_id = f.id and not m.deleted) order by f.created_at desc limit 200`, [ch.id])).rows;
      return send(res, 200, { files: rows }), true;
    }

    /* files: upload raw bytes, download with safe headers (and byte ranges, which iPhone audio needs) */
    if (p === '/api/files' && req.method === 'POST') {
      const voice = req.headers['x-voice'] === '1';
      const mime = clean(String(req.headers['content-type'] || 'application/octet-stream').split(';')[0], 100).toLowerCase() || 'application/octet-stream';
      let name = ''; try { name = clean(decodeURIComponent(String(req.headers['x-file-name'] || '')), 200); } catch (e) { name = ''; }
      const dur = voice ? Number(req.headers['x-duration']) : null;
      if (voice && (!/^audio\//.test(mime) || !(dur > 0 && dur <= 31))) return send(res, 400, { error: 'Voice notes are 30 seconds at most.' }), true;
      const data = await readRaw(req, voice ? MAX_VOICE : MAX_FILE);
      if (!data.length) return send(res, 400, { error: 'That file is empty.' }), true;
      const f = (await q('insert into files (team_id, user_id, name, mime, size, dur, data) values ($1,$2,$3,$4,$5,$6,$7) returning id, name, mime, size, dur',
        [team.id, user.id, name || (voice ? 'voice-note' : 'file'), mime, data.length, voice ? Math.round(dur * 10) / 10 : null, data])).rows[0];
      return send(res, 200, { file: f }), true;
    }
    return false;
  }

  /* Team tasks assigned to someone, for their reminders. */
  async function assignedTasks(client, uid) {
    return (await client.query(`select i.id, i.data from team_items i join team_members m on m.team_id = i.team_id and m.user_id = $1
      where i.coll = 'tasks' and not i.deleted and (i.data->>'who' = $2 or coalesce(i.data->'att', '[]'::jsonb) ? $2)`, [uid, String(uid)])).rows.map((r) => Object.assign({}, r.data, { id: 'team:' + r.id }));
  }

  return { SCHEMA, handle, join, inviteTeam, assignedTasks };
};
