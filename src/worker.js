// JACK ½ on Cloudflare: serves the game and relays live table updates between players.
// Each phone keeps its own small "presence" object (name, avatar, seat, moves; the host's also
// carries the table). This Durable Object only passes those messages along; the host's phone runs the game.
// Player accounts (name + 4-digit PIN) live in a second Durable Object, Accounts, so progress follows a player between devices.

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('Expected a WebSocket', { status: 426 });
      }
      const name = (url.searchParams.get('t') || 'main').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 32) || 'main';
      return env.ROOM.get(env.ROOM.idFromName(name)).fetch(request);
    }
    if (url.pathname.startsWith('/api/') || url.pathname === '/stats' || url.pathname === '/admin') {
      return env.ACCOUNTS.get(env.ACCOUNTS.idFromName('all')).fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
};

const MAX_PLAYERS = 40;      // phones connected to one table at once (players + watchers)
const MAX_MESSAGE = 16384;   // characters; a host's table update is about 4,000, a shared photo adds about 2,500

export class Room {
  constructor(state, env) {
    this.state = state;
  }

  async fetch(request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.accept(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  accept(ws) {
    this.state.acceptWebSocket(ws);
    if (this.state.getWebSockets().length > MAX_PLAYERS) {
      ws.close(1013, 'Table is full');
      return;
    }
    const id = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    ws.serializeAttachment({ id });
    ws.send(JSON.stringify({ t: 'hi', id }));
    // ask everyone already here to send their current state to the newcomer
    this.broadcast({ t: 'j', id }, ws);
  }

  webSocketMessage(ws, msg) {
    if (typeof msg !== 'string' || msg.length > MAX_MESSAGE) return;
    let d;
    try { d = JSON.parse(msg); } catch { return; }
    const a = ws.deserializeAttachment();
    if (!a || !d || d.t !== 'p' || !d.p || typeof d.p !== 'object' || Array.isArray(d.p)) return;
    this.broadcast({ t: 'p', id: a.id, p: d.p }, ws);
  }

  webSocketClose(ws) {
    const a = ws.deserializeAttachment();
    if (a) this.broadcast({ t: 'x', id: a.id }, ws);
    try { ws.close(1000, 'bye'); } catch {}
  }

  webSocketError(ws) {
    this.webSocketClose(ws);
  }

  broadcast(m, skip) {
    const s = JSON.stringify(m);
    for (const w of this.state.getWebSockets()) {
      if (w === skip) continue;
      try { w.send(s); } catch {}
    }
  }
}

/* ---------------- player accounts ---------------- */
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{1,10}[\p{L}\p{N}]$/u; // 3-12 characters
const PIN_RE = /^\d{4}$/;
const MAX_BODY = 40000;          // characters; a saved photo is about 10,000
const MAX_FAILS = 5;             // wrong PINs in a row before an account pauses
const LOCK_MS = 15 * 60 * 1000;  // how long it pauses
const IP_FAILS = 30;             // wrong PINs per hour from one connection, across all names
const IP_SIGNUPS = 10;           // new accounts per day from one connection
const DEVICES = 8;               // devices that can stay signed in to one account
// player numbers page (/stats?k=…): only the key's fingerprint is kept here, never the key itself
const STATS_KEY = '1ebf07b2ba5519fa44cf53a25ec0075c1dff0239814ac9fb6cbef2137af620c9';
const GAP_MAX = 90e3;            // a "still here" signal counts at most this much play time since the last one
const TZ = 'America/Toronto';    // days are counted in this time zone
const dayOf = t => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);

const json = (o, status = 200) => new Response(JSON.stringify(o), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
});
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const rand = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha = async t => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)));
async function pinHash(pin, salt) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations: 2000 }, k, 256));
}
const same = (a, b) => { if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
const cleanName = n => typeof n === 'string' ? n.replace(/\s+/g, ' ').trim() : '';
// only these fields are kept, each checked, so nothing else can be stored through an account
function cleanData(d) {
  d = d && typeof d === 'object' && !Array.isArray(d) ? d : {};
  const ph = typeof d.ph === 'string' && d.ph.length <= 30000 && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(d.ph) ? d.ph : '';
  return {
    bank: Math.max(0, Math.min(1e9, Math.floor(Number(d.bank)) || 0)),
    nm: typeof d.nm === 'string' ? d.nm.replace(/[\u0000-\u001f<>&"]/g, '').replace(/\s+/g, ' ').trim().slice(0, 12) : '',
    av: Number.isInteger(d.av) && d.av >= 0 && d.av < 12 ? d.av : 0,
    ph, avph: !!d.avph && !!ph,
    fl: typeof d.fl === 'string' && /^[A-Z]{2}$/.test(d.fl) ? d.fl : '',
    st: cleanStats(d.st),
    cont: cleanCont(d.cont),
    alb: cleanAlb(d.alb),
  };
}

// sticker albums: owned stickers per album (24-bit masks), Stardust, which albums and months were already paid
function cleanAlb(a) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return null;
  const K = /^\d{4}-\d\d:[a-z0-9]{1,12}$/, M = /^\d{4}-\d\d$/, own = {};
  for (const [k, v] of Object.entries(a.own && typeof a.own === 'object' ? a.own : {}).slice(0, 600)) {
    const n = Math.floor(Number(v)) || 0;
    if (K.test(k) && n > 0 && n < 16777216) own[k] = n;
  }
  const list = (x, re, max) => (Array.isArray(x) ? x : []).filter(v => typeof v === 'string' && re.test(v)).slice(0, max);
  return {
    start: typeof a.start === 'string' && M.test(a.start) ? a.start : null,
    own,
    dust: Math.max(0, Math.min(1e9, Math.floor(Number(a.dust)) || 0)),
    paid: list(a.paid, K, 600),
    mpaid: list(a.mpaid, M, 200),
    // free packs waiting to be opened, and the daily reward state (last claim day, streak day 1-30, last wheel spin day)
    inv: (() => { const v = a.inv && typeof a.inv === 'object' ? a.inv : {}, n = x => Math.max(0, Math.min(999, Math.floor(Number(x)) || 0)); return { c: n(v.c), r: n(v.r), l: n(v.l) }; })(),
    day: (() => { const v = a.day && typeof a.day === 'object' ? a.day : {}, D = /^\d{4}-\d\d-\d\d$/; return { l: typeof v.l === 'string' && D.test(v.l) ? v.l : '', s: Math.max(0, Math.min(30, Math.floor(Number(v.s)) || 0)), w: typeof v.w === 'string' && D.test(v.w) ? v.w : '', b: Math.max(0, Math.min(9, Math.floor(Number(v.b)) || 0)) }; })(),
  };
}

// a career table to continue: the three bots' chips, hands played, the dealer seat and the chips you sat down with
function cleanCont(c) {
  c = c && typeof c === 'object' && !Array.isArray(c) ? c : {};
  const o = {}, num = (v, hi) => Math.max(0, Math.min(hi, Math.floor(Number(v)) || 0));
  for (const [k, v] of Object.entries(c).slice(0, 20)) {
    if (!/^(fun|hs):[0-9]$/.test(k) || !v || typeof v !== 'object' || !Array.isArray(v.b) || v.b.length !== 3) continue;
    o[k] = { b: v.b.map(x => num(x, 1e9)), h: num(v.h, 1e6), d: num(v.d, 3), s: num(v.s, 1e9) };
  }
  return o;
}

// player stats and achievements: only these numeric fields and achievement ids are kept
const ST_KEYS = ['h', 'w', 'big', 'peak', 'clr', 'ai', 'aiw', 's21', 'w14', 'sp', 'nk', 'fw', 'cs', 'bs', 'since', 'sn', 'ko', 'gr', 'l1', 'l2', 'l3', 'grd', 'l4', 'l5', 'l6', 'l7', 'l8', 'cm', 'c1', 'c2', 'c3'];
function cleanStats(s) {
  s = s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  const o = {};
  for (const k of ST_KEYS) o[k] = Math.max(0, Math.min(1e13, Math.floor(Number(s[k])) || 0));
  o.ach = {};
  if (s.ach && typeof s.ach === 'object') for (const [k, v] of Object.entries(s.ach).slice(0, 40)) if (/^[a-z]{2,12}$/.test(k)) o.ach[k] = Math.max(0, Math.min(1e13, Math.floor(Number(v)) || 0));
  return o;
}

export class Accounts {
  constructor(state) {
    this.state = state;
    this.ips = new Map(); // connection -> { f: [times of wrong PINs], s: [times of new accounts] }
    this.sess = new Map(); // open game on one device -> time of its last "still here" signal
  }

  ip(request) {
    const k = request.headers.get('CF-Connecting-IP') || 'local';
    let r = this.ips.get(k);
    if (!r) { r = { f: [], s: [] }; this.ips.set(k, r); if (this.ips.size > 5000) this.ips.delete(this.ips.keys().next().value); }
    const now = Date.now();
    r.f = r.f.filter(t => now - t < 3600e3); r.s = r.s.filter(t => now - t < 86400e3);
    return r;
  }

  async fetch(request) {
    const u = new URL(request.url);
    if (u.pathname === '/stats') return this.statsPage(u);
    if (u.pathname === '/admin') return this.admin(u);
    if (request.method !== 'POST') return json({ e: 'method' }, 405);
    const op = u.pathname.slice(5);
    let b;
    try {
      const t = await request.text();
      if (t.length > MAX_BODY) return json({ e: 'big' }, 413);
      b = JSON.parse(t);
    } catch { return json({ e: 'bad' }, 400); }
    if (!b || typeof b !== 'object') return json({ e: 'bad' }, 400);
    const name = cleanName(b.name), key = 'u:' + name.toLowerCase();
    const st = this.state.storage, now = Date.now();

    if (op === 'hb') return this.beat(b, now);

    if (op === 'signup') {
      if (!NAME_RE.test(name)) return json({ e: 'name' }, 400);
      if (!PIN_RE.test(b.pin || '')) return json({ e: 'pin' }, 400);
      const ip = this.ip(request);
      if (ip.s.length >= IP_SIGNUPS) return json({ e: 'slow' }, 429);
      if (await st.get(key)) return json({ e: 'taken' }, 409);
      const salt = rand(16), token = rand(24);
      const rec = { name, salt, hash: await pinHash(b.pin, salt), toks: [await sha(token)], data: { ...cleanData(b.data), nm: name }, fails: 0, lock: 0, made: now, at: now };
      await st.put(key, rec);
      ip.s.push(now);
      return json({ ok: 1, name, token, data: rec.data });
    }

    if (op === 'login') {
      const ip = this.ip(request);
      if (ip.f.length >= IP_FAILS) return json({ e: 'locked', wait: 60 }, 429);
      const rec = PIN_RE.test(b.pin || '') && await st.get(key);
      if (!rec) { ip.f.push(now); return json({ e: 'wrong' }, 401); }
      if (rec.lock > now) return json({ e: 'locked', wait: Math.ceil((rec.lock - now) / 60000) }, 429);
      if (!same(await pinHash(b.pin, rec.salt), rec.hash)) {
        ip.f.push(now);
        rec.fails = (rec.fails || 0) + 1;
        if (rec.fails >= MAX_FAILS) { rec.fails = 0; rec.lock = now + LOCK_MS; }
        await st.put(key, rec);
        return rec.lock > now ? json({ e: 'locked', wait: 15 }, 429) : json({ e: 'wrong', left: MAX_FAILS - rec.fails }, 401);
      }
      const token = rand(24);
      rec.fails = 0; rec.lock = 0; rec.toks = [await sha(token), ...(rec.toks || [])].slice(0, DEVICES);
      await st.put(key, rec);
      return json({ ok: 1, name: rec.name, token, data: { ...rec.data, nm: rec.name } });
    }

    // everything else needs a signed-in device
    const th = typeof b.token === 'string' && b.token.length === 48 ? await sha(b.token) : '';
    const mine = r => r && th && (r.toks || []).some(t => same(t, th));
    let k = key, rec = await st.get(key);
    // a device still using an old account name finds the account under its new name
    if (!mine(rec)) { const mv = await st.get('m:' + name.toLowerCase()); if (typeof mv === 'string') { const r2 = await st.get(mv); if (mine(r2)) { k = mv; rec = r2; } } }
    if (!mine(rec)) return json({ e: 'auth' }, 401);
    if (op === 'load') return json({ ok: 1, name: rec.name, data: { ...rec.data, nm: rec.name } });
    if (op === 'save') { rec.data = { ...cleanData(b.data), nm: rec.name }; rec.at = now; await st.put(k, rec); return json({ ok: 1, name: rec.name }); }
    if (op === 'logout') { rec.toks = rec.toks.filter(t => !same(t, th)); await st.put(k, rec); return json({ ok: 1 }); }

    // changing the account name or the PIN asks for the PIN again, with the same pause after wrong tries
    if (op === 'rename' || op === 'pin') {
      const ip = this.ip(request);
      if (ip.f.length >= IP_FAILS) return json({ e: 'locked', wait: 60 }, 429);
      if (rec.lock > now) return json({ e: 'locked', wait: Math.ceil((rec.lock - now) / 60000) }, 429);
      if (!PIN_RE.test(b.pin || '') || !same(await pinHash(b.pin, rec.salt), rec.hash)) {
        ip.f.push(now);
        rec.fails = (rec.fails || 0) + 1;
        if (rec.fails >= MAX_FAILS) { rec.fails = 0; rec.lock = now + LOCK_MS; }
        await st.put(k, rec);
        return rec.lock > now ? json({ e: 'locked', wait: 15 }, 429) : json({ e: 'wrongpin', left: MAX_FAILS - rec.fails }, 401);
      }
      rec.fails = 0;
      if (op === 'pin') {
        if (!PIN_RE.test(b.np || '')) return json({ e: 'pin' }, 400);
        rec.salt = rand(16); rec.hash = await pinHash(b.np, rec.salt); rec.at = now;
        await st.put(k, rec);
        return json({ ok: 1, name: rec.name });
      }
      const nn = cleanName(b.nn), nk = 'u:' + nn.toLowerCase();
      if (!NAME_RE.test(nn)) return json({ e: 'name' }, 400);
      if (nk !== k && await st.get(nk)) return json({ e: 'taken' }, 409);
      rec.name = nn; rec.at = now; if (rec.data) rec.data.nm = nn;
      if (nk !== k) {
        rec.olds = [k, ...(rec.olds || []).filter(o => o !== nk)].slice(0, 5);
        await st.put(nk, rec);
        await st.delete(k);
        for (const o of rec.olds) await st.put('m:' + o.slice(2), nk);
        await st.delete('m:' + nn.toLowerCase());
      } else await st.put(k, rec);
      return json({ ok: 1, name: rec.name });
    }
    return json({ e: 'op' }, 404);
  }

  // ---------- who plays, how often and for how long ----------
  // A device sends "start" when the game opens (a visit), "ping" about once a minute while the game is on screen,
  // and "hide" when it goes off screen. Signed-in players count under their account; everyone else as an anonymous guest.
  async beat(b, now) {
    const ID = /^[a-z0-9]{16}$/;
    if (!ID.test(b.gid || '') || !ID.test(b.sid || '') || !['start', 'ping', 'hide'].includes(b.ev)) return json({ e: 'bad' }, 400);
    const st = this.state.storage;
    let who = null;
    const name = cleanName(b.name);
    if (name && typeof b.token === 'string' && b.token.length === 48) {
      const rec = await st.get('u:' + name.toLowerCase()), th = await sha(b.token);
      if (rec && (rec.toks || []).some(t => same(t, th))) who = rec.name;
    }
    const last = this.sess.get(b.sid);
    if (b.ev === 'ping' && last && now - last < 30e3) return json({ ok: 1 }); // too soon, ignore
    const add = last ? Math.max(0, Math.min(now - last, GAP_MAX)) : 0;
    if (b.ev === 'hide') this.sess.delete(b.sid); else this.sess.set(b.sid, now);
    if (this.sess.size > 20000) this.sess.delete(this.sess.keys().next().value);
    const day = dayOf(now), sk = who ? 'st:' + who.toLowerCase() : 'g:' + b.gid;
    const r = (await st.get(sk)) || { first: now, visits: 0, days: 0, ms: 0 };
    if (who) r.n = who;
    if (b.ev === 'start') { r.visits++; if (r.lastDay !== day) { r.days++; r.lastDay = day; } }
    r.ms += add; r.last = now;
    await st.put(sk, r);
    const dk = 'day:' + day, d = (await st.get(dk)) || { a: {}, g: {}, v: 0, ms: 0 };
    if (b.ev === 'start') d.v++;
    d.ms += add;
    if (who) d.a[who] = (d.a[who] || 0) + add;
    else if (d.g[b.gid] != null || Object.keys(d.g).length < 5000) d.g[b.gid] = (d.g[b.gid] || 0) + add;
    await st.put(dk, d);
    return json({ ok: 1 });
  }

  // owner-only test tool, same private key as the stats page: /admin?k=KEY&name=NAME&bank=CHIPS sets that account's chips
  async admin(u) {
    if (!(await sha(u.searchParams.get('k') || '') === STATS_KEY)) return new Response('Not found', { status: 404 });
    const name = cleanName(u.searchParams.get('name') || ''), bank = parseInt(u.searchParams.get('bank'), 10);
    if (!name || !isFinite(bank) || bank < 0 || bank > 1e9) return new Response('Use ?name=NAME&bank=CHIPS', { status: 400 });
    const st = this.state.storage, key = 'u:' + name.toLowerCase(), rec = await st.get(key);
    if (!rec) return new Response('No account called ' + name, { status: 404 });
    const was = rec.data && rec.data.bank;
    rec.data = { ...(rec.data || {}), bank }; rec.at = Date.now();
    await st.put(key, rec);
    return new Response(`${rec.name}: chips ${was} -> ${bank}`, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }

  async statsPage(u) {
    if (!(await sha(u.searchParams.get('k') || '') === STATS_KEY)) return new Response('Not found', { status: 404 });
    const st = this.state.storage, now = Date.now();
    const esc = t => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const dur = ms => { const m = Math.round(ms / 60000); return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + (m % 60) + ' min'; };
    const when = t => t ? new Intl.DateTimeFormat('en-CA', { timeZone: TZ, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(t) : '';
    const days = [];
    for (let i = 0; i < 30; i++) { const k = dayOf(now - i * 864e5); const d = await st.get('day:' + k); days.push([k, d || { a: {}, g: {}, v: 0, ms: 0 }]); }
    const sum = n => { const a = new Set(), g = new Set(); let v = 0, ms = 0; for (const [, d] of days.slice(0, n)) { Object.keys(d.a).forEach(x => a.add(x)); Object.keys(d.g).forEach(x => g.add(x)); v += d.v; ms += d.ms; } return { a: a.size, g: g.size, v, ms }; };
    const accts = [...(await st.list({ prefix: 'st:' })).values()].sort((x, y) => (y.last || 0) - (x.last || 0));
    const signed = [...(await st.list({ prefix: 'u:' })).values()];
    const made = Object.fromEntries(signed.map(r => [r.name.toLowerCase(), r.made]));
    const guests = [...(await st.list({ prefix: 'g:' })).values()];
    const box = (t, o) => `<div class="b"><h3>${t}</h3><p><b>${o.a + o.g}</b> players</p><small>${o.a} with an account · ${o.g} guests<br>${o.v} visits · ${dur(o.ms)} played</small></div>`;
    const rows = accts.map(r => `<tr><td><b>${esc(r.n || '')}</b></td><td>${made[(r.n || '').toLowerCase()] ? when(made[(r.n || '').toLowerCase()]) : ''}</td><td>${r.visits}</td><td>${r.days}</td><td>${dur(r.ms)}</td><td>${r.visits ? dur(r.ms / r.visits) : ''}</td><td>${when(r.last)}</td></tr>`).join('');
    const drows = days.slice(0, 14).map(([k, d]) => `<tr><td>${k}</td><td>${Object.keys(d.a).length}</td><td>${Object.keys(d.g).length}</td><td>${d.v}</td><td>${dur(d.ms)}</td><td>${Object.keys(d.a).map(esc).join(', ')}</td></tr>`).join('');
    const gms = guests.reduce((t, g) => t + (g.ms || 0), 0);
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>JACK ½ players</title>
<style>body{font:15px/1.4 system-ui,sans-serif;margin:0;padding:18px;background:#0e1430;color:#eef}h1{margin:0 0 4px;color:#ffd977}h2{margin:26px 0 8px;color:#ffd977}.r{display:flex;gap:12px;flex-wrap:wrap}.b{background:#18214a;border:1px solid #33407a;border-radius:12px;padding:12px 16px;min-width:180px}.b h3{margin:0;font-size:13px;color:#aab}.b p{margin:4px 0;font-size:22px}.b small{color:#aab}table{border-collapse:collapse;width:100%;background:#18214a;border-radius:12px;overflow:hidden}th,td{padding:8px 10px;text-align:left;border-bottom:1px solid #2a3566;font-size:14px}th{background:#222c5c;color:#ffd977}.m{color:#99a;font-size:13px}</style></head><body>
<h1>JACK ½ · players</h1><div class="m">Updated ${when(now)} (Toronto time). Play time only counts while the game is on screen.</div>
<h2>Totals</h2><div class="r">${box('Today', sum(1))}${box('Last 7 days', sum(7))}${box('Last 30 days', sum(30))}<div class="b"><h3>All time</h3><p><b>${signed.length}</b> accounts</p><small>${guests.length} guest devices · ${dur(gms)} played by guests</small></div></div>
<h2>Accounts</h2><table><tr><th>Name</th><th>Signed up</th><th>Visits</th><th>Days played</th><th>Total time</th><th>Avg per visit</th><th>Last seen</th></tr>${rows || '<tr><td colspan="7">No account activity yet</td></tr>'}</table>
<h2>Day by day</h2><table><tr><th>Day</th><th>Accounts</th><th>Guests</th><th>Visits</th><th>Time played</th><th>Who (accounts)</th></tr>${drows}</table></body></html>`;
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } });
  }
}
