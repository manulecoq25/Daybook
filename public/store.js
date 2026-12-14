/* Daybook sync layer.
   Gives the app the same small interface it used inside Claude:
     db.collection(name).onSnapshot(cb)   db.doc('name/id').set(obj)   db.doc('name/id').delete()
   backed by the Daybook server, offline-first:
   - the last known data is kept on the device, so the app opens with no signal;
   - every change is applied locally at once and queued; the queue is sent when online;
   - changes from your other devices arrive live (server-sent events), and again whenever you return to the app. */
(function () {
  'use strict';
  var TABLES0 = ['tasks', 'projects', 'meta', 'notes'];

  /* One live connection per device, shared: personal changes ('change'), team changes ('team') and chat ('chat'). */
  var es = null, handlers = {};
  function on(name, fn) {
    (handlers[name] = handlers[name] || []).push(fn);
    if (!window.EventSource) return;
    if (!es) {
      es = new EventSource('api/events');
      es.onopen = function () { (handlers.open || []).forEach(function (f) { f(); }); };
    }
    if (name !== 'open' && handlers[name].length === 1) es.addEventListener(name, function (ev) { var d = null; try { d = JSON.parse(ev.data); } catch (e) {} (handlers[name] || []).forEach(function (f) { f(d); }); });
  }
  function closeLive() { if (es) es.close(); es = null; handlers = {}; }

  async function api(path, opt) {
    opt = opt || {};
    var r = await fetch(path, Object.assign({ credentials: 'same-origin' }, opt, {
      headers: Object.assign({ 'Content-Type': 'application/json', 'X-Daybook': '1' }, opt.headers || {})
    }));
    var body = null;
    try { body = await r.json(); } catch (e) {}
    if (!r.ok) { var err = new Error((body && body.error) || ('HTTP ' + r.status)); err.status = r.status; err.body = body; throw err; }
    return body;
  }

  function makeDb(uid, onStatus, onAuthLost, opts) {
    opts = opts || {};
    var TABLES = opts.tables || TABLES0, base = opts.base || 'api/', tag = opts.key || '', event = opts.event || 'change';
    var ck = 'daybook-' + tag + 'cache-' + uid, qk = 'daybook-' + tag + 'queue-' + uid, rk = 'daybook-' + tag + 'rev-' + uid;
    var cache = {}, subs = {}, queue = [], rev = 0, seq = 0, loaded = false;
    TABLES.forEach(function (t) { cache[t] = {}; subs[t] = []; });
    var lastErr = null, flushing = false, loading = false, again = false, dead = false;
    try { var c0 = JSON.parse(localStorage.getItem(ck) || '{}'); TABLES.forEach(function (t) { if (c0[t]) cache[t] = c0[t]; }); } catch (e) {}
    try { queue = JSON.parse(localStorage.getItem(qk) || '[]'); } catch (e) {}
    try { rev = Number(localStorage.getItem(rk) || 0) || 0; } catch (e) {}
    queue.forEach(function (o) { seq = Math.max(seq, o.s || 0); });

    function persist() { try { localStorage.setItem(ck, JSON.stringify(cache)); localStorage.setItem(qk, JSON.stringify(queue)); localStorage.setItem(rk, String(rev)); } catch (e) {} }
    function status() { if (onStatus) onStatus({ pending: queue.length, error: lastErr, loaded: loaded }); }
    function snap(t) {
      return { docs: Object.keys(cache[t]).map(function (id) { var x = cache[t][id]; return { id: id, data: function () { return x; } }; }), metadata: { fromCache: !loaded } };
    }
    function emit(t) { subs[t].forEach(function (cb) { try { cb(snap(t)); } catch (e) { console.error(e); } }); }
    function pending() { var s = {}; queue.forEach(function (o) { s[o.c + '/' + o.id] = 1; }); return s; }
    function lost(e) { if (e && (e.status === 401 || (opts.base && e.status === 403))) { if (onAuthLost) onAuthLost(e); return true; } return false; }

    async function flush() {
      if (flushing) return;
      flushing = true;
      try {
        while (queue.length && navigator.onLine !== false) {
          var batch = queue.slice(0, 200), sent = {};
          batch.forEach(function (o) { sent[o.s] = 1; });
          try {
            await api(base + 'ops', { method: 'POST', body: JSON.stringify({ ops: batch.map(function (o) { return { t: o.t, c: o.c, id: o.id, data: o.data }; }) }) });
            queue = queue.filter(function (o) { return !sent[o.s]; });
            lastErr = null; persist();
          } catch (e) { lastErr = e.message; lost(e); break; }
        }
      } finally { flushing = false; status(); }
    }

    async function load() {
      if (loading) { again = true; return; }
      loading = true;
      try {
        var more = true, changed = {};
        while (more) {
          var res = await api(base + 'sync?since=' + rev);
          var pend = pending();
          res.rows.forEach(function (r) {
            if (!cache[r.c] || pend[r.c + '/' + r.id]) return;
            if (r.deleted) delete cache[r.c][r.id]; else cache[r.c][r.id] = Object.assign({}, r.data, { id: r.id });
            changed[r.c] = 1;
          });
          rev = res.rev; more = res.more;
        }
        var first = !loaded; loaded = true; lastErr = null; persist();
        TABLES.forEach(function (t) { if (first || changed[t]) emit(t); });
      } catch (e) { lastErr = e.message; lost(e); }
      finally {
        loading = false; status();
        if (again) { again = false; load(); }
      }
    }

    function refresh() { return flush().then(load); }

    on(event, function (d) { if (!dead && (!opts.only || opts.only(d))) load(); });
    on('open', function () { if (!dead) load(); });
    addEventListener('online', function () { if (!dead) refresh(); });
    document.addEventListener('visibilitychange', function () { if (!document.hidden && !dead) refresh(); });
    setInterval(function () { if (queue.length && !dead) flush(); }, 30000);
    setInterval(function () { if (!dead) load(); }, 5 * 60000);
    refresh();

    function write(t, id, op) {
      op.s = ++seq;
      queue = flushing ? queue.concat([op]) : queue.filter(function (x) { return !(x.c === t && x.id === id); }).concat([op]);
      persist(); emit(t); status(); flush();
    }
    return {
      collection: function (t) {
        return { onSnapshot: function (cb) { subs[t].push(cb); setTimeout(function () { cb(snap(t)); }, 0); return function () {}; } };
      },
      doc: function (p) {
        var parts = p.split('/'), t = parts[0], id = parts[1];
        return {
          set: async function (o) { cache[t][id] = Object.assign({}, o, { id: id }); write(t, id, { t: 'set', c: t, id: id, data: o }); },
          delete: async function () { delete cache[t][id]; write(t, id, { t: 'del', c: t, id: id }); }
        };
      },
      pending: function () { return queue.length; },
      isLoaded: function () { return loaded; },
      refresh: refresh,
      close: function () { dead = true; }
    };
  }

  window.DaybookStore = { makeDb: makeDb, api: api, on: on, closeLive: closeLive };
})();
