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
      const t = (url.searchParams.get('t') || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 32);
      // copies of the game opened before private tables had their own rooms still meet in "main"
      return env.ROOM.get(env.ROOM.idFromName(t === 'main' || !t ? 'main' : 't:' + t)).fetch(request);
    }
    // friends' tables: open one, or find one by its code or link
    if (url.pathname === '/api/table/new' || url.pathname === '/api/table/find') {
      return env.ROOM.get(env.ROOM.idFromName('#tables')).fetch(request);
    }
    if (url.pathname.startsWith('/api/') || url.pathname === '/stats') {
      return env.ACCOUNTS.get(env.ACCOUNTS.idFromName('all')).fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
};

/* ---------------- friends' tables ----------------
   Every table is its own room, reached by a long secret id that only the invite link carries. The 4-digit code is a
   short name for it: the "#tables" object knows which code belongs to which room, and slows down anyone who keeps guessing. */
const MAX_PLAYERS = 40;      // phones connected to one table at once (players + viewers)
const MAX_MESSAGE = 16384;   // characters; a host's table update is about 4,000, a shared photo adds about 2,500
const HOST_GONE = 2 * 60e3;  // a table closes when its host has been away this long
const TABLE_MAX = 24 * 3600e3; // no table lives longer than a day
const CODE_FAILS = 8;        // wrong codes from one connection before it has to wait
const CODE_WAIT = 10 * 60e3; // how long it waits
const TABLES_HOUR = 30;      // new tables per hour from one connection
const CLOSED = 4404;         // tells the game "this table is closed", so it stops trying
const easyCode = c => /^(\d)\1+$/.test(c) || '0123456789'.includes(c) || '9876543210'.includes(c) || /^(\d\d)\1$/.test(c) || c === '2580';

export class Room {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/ws') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      await this.enter(server, url.searchParams.get('t') || '', url.searchParams.get('k') || '');
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname.startsWith('/api/table/')) return this.tables(url.pathname.slice(11), request);
    // the rest is only reachable from this file, never from the internet
    const b = await request.json().catch(() => ({})), st = this.state.storage;
    if (url.pathname === '/open') { await st.put('rec', { code: b.code, id: b.id, h: b.h, t: Date.now() }); await st.setAlarm(Date.now() + HOST_GONE); return json({ ok: true }); }
    if (url.pathname === '/state') { const r = await st.get('rec'); return json({ open: !!r && Date.now() - r.t < TABLE_MAX }); }
    if (url.pathname === '/free') { const c = await st.get('c:' + b.code); if (c && c.id === b.id) await st.delete('c:' + b.code); await st.delete('i:' + b.id); return json({ ok: true }); }
    return json({ e: 'nope' }, 404);
  }

  // ----- the list of codes (only the "#tables" object) -----
  room(id, path, body) { return this.env.ROOM.get(this.env.ROOM.idFromName('t:' + id)).fetch(new Request('https://room' + path, { method: 'POST', body: JSON.stringify(body || {}) })).then(r => r.json()); }
  async tables(op, request) {
    if (request.method !== 'POST') return json({ e: 'nope' }, 405);
    const st = this.state.storage, now = Date.now(), ip = (request.headers.get('cf-connecting-ip') || 'local').slice(0, 60);
    const b = await request.json().catch(() => null) || {};
    if (op === 'new') {
      const n = (await st.get('n:' + ip)) || { t: now, n: 0 }; if (now - n.t > 3600e3) { n.t = now; n.n = 0; }
      if (n.n >= TABLES_HOUR) return json({ e: 'slow' }, 429);
      n.n++; await st.put('n:' + ip, n);
      if (now - ((await st.get('swept')) || 0) > 3600e3) await this.sweep(now);
      for (let k = 0; k < 60; k++) {
        const code = String(1000 + crypto.getRandomValues(new Uint32Array(1))[0] % 9000);
        if (easyCode(code)) continue;
        const c = await st.get('c:' + code);
        if (c) { if ((await this.room(c.id, '/state')).open) continue; await st.delete('i:' + c.id); }
        const id = rand(8), key = rand(16);
        await st.put('c:' + code, { id, t: now }); await st.put('i:' + id, { code, t: now });
        await this.room(id, '/open', { id, code, h: await sha(key) });
        return json({ ok: true, id, code, key });
      }
      return json({ e: 'busy' }, 503);
    }
    // find: by code (typed) or by id (invite link)
    const f = (await st.get('f:' + ip)) || { t: now, n: 0 }; if (now - f.t > CODE_WAIT) { f.t = now; f.n = 0; }
    // an invite link can't be guessed, so it always works; only typed codes are slowed down
    if (f.n >= CODE_FAILS && !b.id) return json({ e: 'wait', wait: Math.max(1, Math.ceil((f.t + CODE_WAIT - now) / 60e3)) }, 429);
    let id = '', code = '';
    if (typeof b.id === 'string' && /^[a-f0-9]{16}$/.test(b.id)) { const i = await st.get('i:' + b.id); if (i) { id = b.id; code = i.code; } }
    else if (typeof b.code === 'string' && /^\d{4}$/.test(b.code)) { const c = await st.get('c:' + b.code); if (c) { id = c.id; code = b.code; } }
    if (id && (await this.room(id, '/state')).open) return json({ ok: true, id, code });
    if (b.code) { if (!f.n) f.t = now; f.n++; await st.put('f:' + ip, f); }
    return json({ e: 'none', left: b.code ? CODE_FAILS - f.n : undefined }, 404);
  }
  async sweep(now) {
    const st = this.state.storage; await st.put('swept', now);
    for (const p of ['c:', 'i:', 'n:', 'f:']) for (const [k, v] of await st.list({ prefix: p })) if (now - (v.t || 0) > TABLE_MAX) await st.delete(k);
  }

  // ----- one table -----
  async enter(ws, t, key) {
    const main = !t || t === 'main', st = this.state.storage;
    let host = 0;
    if (!main) {
      const rec = await st.get('rec');
      if (!rec || Date.now() - rec.t > TABLE_MAX) { this.state.acceptWebSocket(ws); return this.bye(ws, CLOSED, 'closed'); }
      host = key && await sha(key) === rec.h ? 1 : 0;
    }
    this.state.acceptWebSocket(ws);
    if (this.here().length > MAX_PLAYERS && !host) return this.bye(ws, 1013, 'Table is full');
    if (host) {
      for (const w of this.here()) { const a = w.deserializeAttachment(); if (w !== ws && a && a.h) { this.broadcast({ t: 'x', id: a.id }, w); w.serializeAttachment({ id: a.id, old: 1 }); try { w.close(1000, 'replaced'); } catch {} } }
      await st.deleteAlarm();
    }
    const id = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    ws.serializeAttachment(main ? { id, m: 1 } : { id, h: host });
    ws.send(JSON.stringify({ t: 'hi', id }));
    // ask everyone already here to send their current state to the newcomer
    this.broadcast({ t: 'j', id }, ws);
  }
  here() { return this.state.getWebSockets(); }
  // say why first: the closing signal alone can reach the player several seconds late
  bye(ws, c, why) { try { ws.send(JSON.stringify({ t: 'z', c })); } catch {} try { ws.close(c, why); } catch {} }

  async webSocketMessage(ws, msg) {
    if (typeof msg !== 'string' || msg.length > MAX_MESSAGE) return;
    let d;
    try { d = JSON.parse(msg); } catch { return; }
    const a = ws.deserializeAttachment();
    if (!a || !d) return;
    if (d.t === 'end' && a.h) return this.end();
    if (d.t !== 'p' || !d.p || typeof d.p !== 'object' || Array.isArray(d.p)) return;
    // only the host can speak for the table
    if (!a.m && !a.h) { delete d.p.tb; delete d.p.g; delete d.p.sec; }
    this.broadcast({ t: 'p', id: a.id, p: d.p, ...(a.h ? { h: 1 } : {}) }, ws);
  }

  async webSocketClose(ws) {
    const a = ws.deserializeAttachment();
    if (a && !a.old) this.broadcast({ t: 'x', id: a.id }, ws);
    try { ws.close(1000, 'bye'); } catch {}
    // the host is gone: the table waits a little for them to come back
    if (a && a.h && await this.state.storage.get('rec')) await this.state.storage.setAlarm(Date.now() + HOST_GONE);
  }

  async webSocketError(ws) {
    return this.webSocketClose(ws);
  }

  async alarm() {
    const rec = await this.state.storage.get('rec'); if (!rec) return;
    if (this.here().some(w => { const a = w.deserializeAttachment(); return a && a.h; })) return;
    return this.end();
  }
  // the table is closed: everyone is told, and its code can be used again
  async end() {
    const st = this.state.storage, rec = await st.get('rec');
    await st.deleteAll(); await st.deleteAlarm();
    for (const w of this.here()) { const a = w.deserializeAttachment(); if (a) w.serializeAttachment({ id: a.id, old: 1 }); this.bye(w, CLOSED, 'closed'); }
    if (rec) await this.env.ROOM.get(this.env.ROOM.idFromName('#tables')).fetch(new Request('https://room/free', { method: 'POST', body: JSON.stringify({ code: rec.code, id: rec.id }) }));
  }

  broadcast(m, skip) {
    const s = JSON.stringify(m);
    for (const w of this.here()) {
      if (w === skip) continue;
      const a = w.deserializeAttachment(); if (a && a.old) continue;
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
const IDLE_MS = 75e3;            // no sign of the device in use for this long: another one may carry on without asking
const DEVICES = 8;               // devices that can stay signed in to one account
// friends
const FR_MAX = 100;              // friends per account
const FR_ASKS = 50;              // open requests, sent or received
const FR_HOUR = 30;              // names an account can try to add per hour
const FR_LOOKS = 200;            // searches while typing, per account per hour
const ON_MS = 50e3;              // heard from within this time (and on screen): online
const INV_MS = 5 * 60e3;         // an invite to a table can be answered for this long
const INV_GAP = 15e3;            // between two invites to the same friend
const TABLE_ID = /^[a-f0-9]{16}$/, FRIEND_ID = /^[a-f0-9]{16}$/;
// a short mark for a saved photo, so a photo is only sent again when it changed
const markOf = t => { let h = 5381; for (let i = 0; i < t.length; i++) h = (h * 33 ^ t.charCodeAt(i)) >>> 0; return h.toString(36); };
// player numbers page (/stats?k=…): only the key's fingerprint is kept here, never the key itself
const STATS_KEY = '1ebf07b2ba5519fa44cf53a25ec0075c1dff0239814ac9fb6cbef2137af620c9';
// the page also asks for a PIN that the owner picks on the page itself; only its scrambled form is stored
const OWN_OPEN = 15 * 60e3;      // the page locks itself again after this long without use
const OWN_RESET = 1;             // forgotten PIN: raise this number and the page asks for a new one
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
const ST_KEYS = ['h', 'w', 'big', 'peak', 'clr', 'ai', 'aiw', 's21', 'w14', 'sp', 'nk', 'fw', 'cs', 'bs', 'since', 'sn', 'ko', 'gr', 'l1', 'l2', 'l3', 'grd', 'l4', 'l5', 'l6', 'l7', 'l8', 'cm', 'c1', 'c2', 'c3', 'c4', 'days', 'rf', 'vo', 'vw'];
function cleanStats(s) {
  s = s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  const o = {};
  for (const k of ST_KEYS) o[k] = Math.max(0, Math.min(1e13, Math.floor(Number(s[k])) || 0));
  o.ach = {};
  if (s.ach && typeof s.ach === 'object') for (const [k, v] of Object.entries(s.ach).slice(0, 40)) if (/^[a-z]{2,12}$/.test(k)) o.ach[k] = Math.max(0, Math.min(1e13, Math.floor(Number(v)) || 0));
  // which of Jackie's tips this player has already seen, so they don't come back on a new phone or the home-screen app
  o.tp = {};
  if (s.tp && typeof s.tp === 'object') for (const k of Object.keys(s.tp).slice(0, 60)) if (/^[\w-]{1,24}$/.test(k) && s.tp[k]) o.tp[k] = 1;
  return o;
}

// ---------- account history: what changed an account's chips and rewards, and when ----------
// Written by the server when an account is saved. It is only ever read by the owner's private page; nothing here can change an account.
const LOG_MAX = 1000;            // entries kept per account
const SES_GAP = 30 * 60e3;       // a break longer than this starts a new line for the same table
const EV_KINDS = new Set(['day', 'whl', 'whb', 'pk', 'pkr', 'pko', 'alb', 'ach', 'les', 'rf']);
const devOf = r => { const a = r.headers.get('User-Agent') || ''; return /iPhone/.test(a) ? 'iPhone' : /iPad/.test(a) ? 'iPad' : /Android/.test(a) ? 'Android' : /Macintosh/.test(a) ? 'Mac or iPad' : /Windows/.test(a) ? 'Windows PC' : 'Other device'; };
const int = v => Number.isInteger(v) && Math.abs(v) <= 1e9;
// works out the history lines for one save; changes rec.ses / rec.evs and returns the finished lines
function historyOf(rec, nd, b, dev, now) {
  const old = rec.data || {}, out = [], from = old.bank | 0, to = nd.bank;
  let run = from;
  // this device last knew a different chip count than the account has: another device saved in between
  if (int(b.pb) && b.pb !== from && b.pa !== from) { out.push({ t: now, k: 'syn', d: b.pb - from, b: b.pb, x: String(from), v: dev }); run = b.pb; }
  const seen = new Set(rec.evs || []), evs = [];
  for (const e of (Array.isArray(b.ev) ? b.ev : []).slice(0, 60)) {
    if (!e || !EV_KINDS.has(e.k) || !int(e.d) || typeof e.i !== 'string' || !/^[a-z0-9]{6,16}$/.test(e.i) || seen.has(e.i)) continue;
    seen.add(e.i);
    const t = Number.isInteger(e.t) && e.t <= now && now - e.t < 30 * 864e5 ? e.t : now;
    evs.push({ t, k: e.k, d: e.d, x: typeof e.x === 'string' && /^[\w:|.,+-]{0,40}$/.test(e.x) ? e.x : '', v: dev });
  }
  rec.evs = [...seen].slice(-120);
  // chips that no reward explains were won or lost at a table
  const rest = to - run - evs.reduce((t, e) => t + e.d, 0);
  const hands = Math.max(0, ((nd.st && nd.st.h) || 0) - ((old.st && old.st.h) || 0));
  const tb = typeof b.tb === 'string' && /^(fun|hs):\d{1,5}$/.test(b.tb) ? b.tb : '';
  let ses = rec.ses || null;
  if (ses && (now - ses.e > SES_GAP || out.length || (tb && ses.x && tb !== ses.x))) { out.unshift(ses); ses = null; }
  if ((rest && tb) || hands) {
    if (!ses) ses = { t: now, e: now, k: 'tb', d: 0, h: 0, x: tb, b: run, v: dev };
    ses.d += rest; ses.h += hands; ses.e = now; run += rest; ses.b = run; if (tb) ses.x = tb;
  } else if (rest) { if (ses) { out.push(ses); ses = null; } run += rest; out.push({ t: now, k: 'oth', d: rest, b: run, x: '', v: dev }); }
  if (ses && evs.some(e => e.k !== 'ach')) { out.push(ses); ses = null; }
  for (const e of evs) { run += e.d; out.push({ ...e, b: run }); }
  if (ses) ses.b = run;
  // a daily reward that the game didn't announce itself (an older copy of the game still open)
  const od = (old.alb && old.alb.day) || {}, dy = (nd.alb && nd.alb.day) || {};
  if (dy.l && dy.l > (od.l || '') && !evs.some(e => e.k === 'day')) out.push({ t: now, k: 'day', d: 0, b: run, x: dy.s + '|' + dy.l, v: dev });
  rec.ses = ses;
  return out;
}

export class Accounts {
  constructor(state) {
    this.state = state;
    this.live = new Map(); // account -> when the device in use was last heard from
    this.sess = new Map(); // open game on one device -> time of its last "still here" signal
    // (this object goes to sleep after a few quiet seconds and forgets these: anything that matters is also in storage or on the doorbell lines)
    // the phone's "ping" on the doorbell line is answered without waking anything up
    try { if (state.setWebSocketAutoResponse) state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong')); } catch {}
  }

  // ---------- friends ----------
  // Friends are kept by a private account id, so changing a name doesn't break anything. Only accepted friends can see
  // each other online or send invites. 'fr:<id>': f friends, q requests received, o requests sent, no turned down,
  // nw news to show, iv the invite waiting for this player, an answers to this player's own invites, as when names were tried
  async friends(id) { return { f: [], q: [], o: [], no: [], nw: [], an: {}, as: [], ...((await this.state.storage.get('fr:' + id)) || {}) }; }
  async idOf(k, rec) {
    const st = this.state.storage;
    if (!rec.lid) { await this.log(rec, () => []); await st.put(k, rec); }
    if ((await st.get('id:' + rec.lid)) !== k) await st.put('id:' + rec.lid, k);
    return rec.lid;
  }
  async byId(id) { const k = await this.state.storage.get('id:' + id), rec = typeof k === 'string' ? await this.state.storage.get(k) : null; return rec ? { k, rec } : null; }
  // the doorbell lines of the players who have the game open. Each line remembers whose it is (i), which device (d), when that device was
  // last heard from (at) and where the player is (s: 0 lobby, 1 a game against bots, 2 a friends' table, 3 a lesson); this survives sleep
  lines(id) { const o = []; try { for (const w of this.state.getWebSockets()) { const a = w.deserializeAttachment(); if (a && a.i && (!id || a.i === id)) o.push([w, a]); } } catch {} return o; }
  mark(id, dv, at, s) { for (const [w, a] of this.lines(id)) if (a.d === dv) try { w.serializeAttachment({ ...a, at, s }); } catch {} }
  who(now) { const m = new Map(); for (const [, a] of this.lines()) if (a.s != null && now - a.at < ON_MS && (!m.has(a.i) || m.get(a.i).at < a.at)) m.set(a.i, a); return m; }
  // when the device in use was last heard from
  heard(k, rec) { return Math.max(this.live.get(k) || 0, 0, ...(rec.lid ? this.lines(rec.lid).filter(([, a]) => a.d === rec.act).map(([, a]) => a.at || 0) : [])); }
  face(rec) { const d = rec.data || {}; return { n: rec.name, av: d.av | 0, ...(d.fl ? { fl: d.fl } : {}), ...(d.avph && d.ph ? { p: markOf(d.ph) } : {}) }; }
  // the doorbell: tells a player's open game to come and look right now (it carries nothing else)
  ring(id) { for (const [w] of this.lines(id)) try { w.send('{"t":"n"}'); } catch {} }
  async pair(me, F, you, Y, myName) {
    const st = this.state.storage, cut = (o, id) => { for (const l of ['q', 'o', 'no', 'f']) o[l] = o[l].filter(x => x !== id); };
    cut(F, you); cut(Y, me); F.f.push(you); Y.f.push(me); Y.nw = [...Y.nw, { k: 'f', n: myName }].slice(-10);
    await st.put('fr:' + me, F); await st.put('fr:' + you, Y); this.ring(you);
  }
  async friendOp(op, b, k, rec, now) {
    const st = this.state.storage, me = await this.idOf(k, rec), F = await this.friends(me), id = typeof b.i === 'string' && FRIEND_ID.test(b.i) ? b.i : '';
    if (op === 'fr') {
      const f = [], q = [], o = [], t = TABLE_ID.test(b.t || '') ? b.t : '', W = this.who(now);
      for (const i of F.f) {
        const x = await this.byId(i); if (!x) continue;
        const v = t && W.has(i) ? (await this.friends(i)).iv : null, a = F.an[i], on = W.has(i);
        f.push({ i, ...this.face(x.rec), on: on ? 1 : 0, ...(on ? { s: W.get(i).s } : {}),
          ...(t && v && v.i === me && v.t === t && now - v.at < INV_MS ? { iv: 'sent' } : t && a && a.t === t && now - a.at < INV_MS ? { iv: a.a } : {}) });
      }
      for (const i of F.q) { const x = await this.byId(i); if (x) q.push({ i, ...this.face(x.rec) }); }
      for (const i of F.o) { const x = await this.byId(i); if (x) o.push({ i, n: x.rec.name }); } // not friends yet: nothing but the name
      return json({ ok: 1, me: rec.name, f, q, o });
    }
    // the search box: players whose name starts with what was typed (3 letters or more). Only the name, face and flag, never if they're online
    if (op === 'fsr') {
      const s = cleanName(b.s).toLowerCase(), h = Math.floor(now / 3600e3); if (s.length < 3 || s.length > 12 || !/^[\p{L}\p{N} ._-]+$/u.test(s)) return json({ ok: 1, r: [] });
      if (!F.lk || F.lk[0] !== h) F.lk = [h, 0]; if (F.lk[1] >= FR_LOOKS) return json({ e: 'slow' }, 429); F.lk[1]++; await st.put('fr:' + me, F);
      const hit = [...await st.list({ prefix: 'u:' + s, limit: 7 })], mv = await st.get('m:' + s); // an old name still finds its owner
      if (typeof mv === 'string' && !hit.some(([q]) => q === mv)) { const x = await st.get(mv); if (x) hit.unshift([mv, x]); }
      hit.sort((x, y) => (y[0] === 'u:' + s) - (x[0] === 'u:' + s));
      const r = hit.slice(0, 7).map(([q, x]) => ({ ...this.face(x), st: q === k ? 'me' : F.f.includes(x.lid) ? 'f' : F.o.includes(x.lid) ? 'o' : F.q.includes(x.lid) ? 'q' : '', ...(x.lid && F.q.includes(x.lid) ? { i: x.lid } : {}) })).slice(0, 6);
      return json({ ok: 1, r });
    }
    if (op === 'fsp') { // the photo of a player found with the search
      const x = await st.get('u:' + cleanName(b.n).toLowerCase()), d = x && x.data; return json({ ok: 1, ph: d && d.avph && d.ph ? d.ph : '' });
    }
    if (op === 'fadd') {
      F.as = F.as.filter(t => now - t < 3600e3); if (F.as.length >= FR_HOUR) return json({ e: 'slow' }, 429);
      F.as.push(now); await st.put('fr:' + me, F);
      const to = cleanName(b.to); let k2 = 'u:' + to.toLowerCase(), r2 = NAME_RE.test(to) ? await st.get(k2) : null;
      if (!r2 && NAME_RE.test(to)) { const mv = await st.get('m:' + to.toLowerCase()); if (typeof mv === 'string') { k2 = mv; r2 = await st.get(mv); } }
      if (!r2) return json({ e: 'none' }, 404);
      if (k2 === k) return json({ e: 'self' }, 400);
      const you = await this.idOf(k2, r2), Y = await this.friends(you);
      if (F.f.includes(you)) return json({ e: 'already', n: r2.name }, 409);
      if (F.f.length >= FR_MAX) return json({ e: 'full' }, 409);
      // they had already asked (even if it was turned down before): that makes it a yes on both sides
      if (Y.o.includes(me)) { if (Y.f.length >= FR_MAX) return json({ e: 'full2', n: r2.name }, 409); await this.pair(me, F, you, Y, rec.name); return json({ ok: 1, n: r2.name, st: 'friends' }); }
      if (F.o.includes(you)) return json({ ok: 1, n: r2.name, st: 'sent' });
      if (F.o.length >= FR_ASKS) return json({ e: 'many' }, 409);
      F.o.push(you); await st.put('fr:' + me, F);
      // someone who already said no isn't asked again; they can still add this player themselves
      if (!Y.no.includes(me) && Y.q.length < FR_ASKS) { Y.q.push(me); Y.nw = [...Y.nw, { k: 'q', n: rec.name }].slice(-10); await st.put('fr:' + you, Y); this.ring(you); }
      return json({ ok: 1, n: r2.name, st: 'sent' });
    }
    if (!id) return json({ e: 'bad' }, 400);
    if (op === 'fok') {
      if (F.f.includes(id)) return json({ ok: 1 });
      const x = F.q.includes(id) && await this.byId(id); if (!x) return json({ e: 'gone' }, 404);
      if (F.f.length >= FR_MAX) return json({ e: 'full' }, 409);
      const Y = await this.friends(id); if (Y.f.length >= FR_MAX) return json({ e: 'full2', n: x.rec.name }, 409);
      await this.pair(me, F, id, Y, rec.name); return json({ ok: 1, n: x.rec.name });
    }
    if (op === 'fno') {
      if (!F.q.includes(id)) return json({ ok: 1 });
      F.q = F.q.filter(x => x !== id); F.no = [...F.no.filter(x => x !== id), id].slice(-300); await st.put('fr:' + me, F); return json({ ok: 1 });
    }
    if (op === 'fdel') { // remove a friend, or take back a request
      const Y = await this.friends(id), had = F.f.includes(id) || F.o.includes(id); if (!had) return json({ ok: 1 });
      if (Y.iv && Y.iv.i === me) delete Y.iv; if (F.iv && F.iv.i === id) delete F.iv; delete F.an[id]; delete Y.an[me];
      F.f = F.f.filter(x => x !== id); F.o = F.o.filter(x => x !== id); Y.f = Y.f.filter(x => x !== me); if (Y.q.includes(me)) { Y.q = Y.q.filter(x => x !== me); Y.nw = Y.nw.filter(x => x.k !== 'q' || x.n !== rec.name); }
      await st.put('fr:' + me, F); await st.put('fr:' + id, Y);
      this.ring(id); return json({ ok: 1 });
    }
    if (op === 'fph') { // the photo of a friend, or of someone who asked to be one
      const x = (F.f.includes(id) || F.q.includes(id)) && await this.byId(id), d = x && x.rec.data; return json({ ok: 1, ph: d && d.avph && d.ph ? d.ph : '' });
    }
    if (op === 'finv') {
      if (!TABLE_ID.test(b.t || '')) return json({ e: 'bad' }, 400);
      const x = F.f.includes(id) && await this.byId(id); if (!x) return json({ e: 'gone' }, 404);
      const w = this.who(now).get(id); if (!w) return json({ e: 'off', n: x.rec.name }, 409);
      if (w.s === 2) return json({ e: 'busy', n: x.rec.name }, 409);
      const Y = await this.friends(id), v = Y.iv; if (v && v.i === me && v.t === b.t && now - v.at < INV_GAP) return json({ ok: 1, n: x.rec.name });
      Y.iv = { id: rand(6), i: me, t: b.t, at: now }; await st.put('fr:' + id, Y); if (F.an[id]) { delete F.an[id]; await st.put('fr:' + me, F); }
      this.ring(id);
      return json({ ok: 1, n: x.rec.name });
    }
    if (op === 'finr') { // the answer to an invite: yes, no, or nobody touched it
      const v = F.iv; if (!v || v.id !== b.id || v.i !== id) return json({ ok: 1 });
      delete F.iv; await st.put('fr:' + me, F);
      if (b.a !== 'yes') { const Y = await this.friends(id); for (const k of Object.keys(Y.an)) if (now - Y.an[k].at > INV_MS) delete Y.an[k]; Y.an[me] = { t: v.t, at: now, a: b.a === 'no' ? 'no' : 'none' }; await st.put('fr:' + id, Y); }
      this.ring(id); return json({ ok: 1 });
    }
    return json({ e: 'op' }, 404);
  }
  // what the "still here" check brings back: open requests, news, and an invite to a table
  async news(rec, now) {
    if (!rec.lid) return {};
    const o = {}, F = await this.state.storage.get('fr:' + rec.lid); if (!F) return o;
    if (F.q.length) o.q = F.q.length;
    if (F.nw && F.nw.length) { o.nw = F.nw; F.nw = []; await this.state.storage.put('fr:' + rec.lid, F); }
    const v = F.iv;
    if (v && now - v.at < INV_MS) { const x = F.f.includes(v.i) && await this.byId(v.i); if (x) o.iv = { id: v.id, i: v.i, t: v.t, left: INV_MS - (now - v.at), ...this.face(x.rec) }; }
    return o;
  }
  // the doorbell line: a signed-in game says who it is once, then only listens
  async webSocketMessage(ws, msg) {
    if (typeof msg !== 'string' || msg.length > 300 || ws.deserializeAttachment()) return;
    let b; try { b = JSON.parse(msg); } catch { return; }
    const st = this.state.storage, name = cleanName(b && b.name).toLowerCase(), th = b && typeof b.token === 'string' && b.token.length === 48 ? await sha(b.token) : '';
    let k = 'u:' + name, rec = await st.get(k); const mine = r => r && th && (r.toks || []).some(t => same(t, th));
    if (!mine(rec)) { const mv = await st.get('m:' + name); if (typeof mv === 'string') { k = mv; rec = await st.get(mv); } }
    if (!mine(rec)) { try { ws.close(4401, 'sign in'); } catch {} return; }
    ws.serializeAttachment({ i: await this.idOf(k, rec), d: typeof b.dv === 'string' ? b.dv.slice(0, 12) : '', at: Date.now() }); try { ws.send('{"t":"n"}'); } catch {}
  }
  async webSocketClose(ws) { try { ws.close(1000, 'bye'); } catch {} }
  async webSocketError(ws) { return this.webSocketClose(ws); }

  // the count of wrong PINs and new accounts per connection; the connection's address itself is never stored, only a scrambled mark of it
  async ip(request) {
    const st = this.state.storage, k = 'ip:' + (await sha('jack-half ' + (request.headers.get('CF-Connecting-IP') || 'local'))).slice(0, 20), now = Date.now();
    const r = (await st.get(k)) || { f: [], s: [] };
    r.f = r.f.filter(t => now - t < 3600e3); r.s = r.s.filter(t => now - t < 86400e3); r.t = now;
    return { ...r, k };
  }
  async ipPut(r) {
    const st = this.state.storage, { k, ...v } = r; await st.put(k, v);
    const now = Date.now(); if (now - ((await st.get('ipswept')) || 0) < 86400e3) return; // old ones are thrown away once a day
    await st.put('ipswept', now); for (const [x, y] of await st.list({ prefix: 'ip:' })) if (now - (y.t || 0) > 86400e3) await st.delete(x);
  }

  // add lines to an account's history; a problem here must never stop a player's progress from being saved
  async log(rec, make) {
    try {
      const st = this.state.storage, now = Date.now(), first = !rec.lid;
      if (first) rec.lid = rand(8);
      const add = make(now), key = 'log:' + rec.lid;
      if (first) { const d = rec.data || {}, dy = (d.alb && d.alb.day) || {}; add.unshift({ t: now, k: 'beg', d: 0, b: d.bank | 0, x: (dy.s | 0) + '|' + (dy.l || ''), v: '' }); }
      if (!add.length) return;
      const l = (await st.get(key)) || [];
      l.push(...add);
      await st.put(key, l.slice(-LOG_MAX));
    } catch {}
  }

  async fetch(request) {
    const u = new URL(request.url);
    if (u.pathname === '/stats') return this.statsPage(u, request);
    if (u.pathname === '/api/live') {
      if (request.headers.get('Upgrade') !== 'websocket') return json({ e: 'ws' }, 426);
      if (this.state.getWebSockets().length > 5000) return json({ e: 'full' }, 503); // the game still works without it, only slower
      const [client, server] = Object.values(new WebSocketPair());
      this.state.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }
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
    // one device at a time: each open copy of the game has its own id, and only the one in use may save
    const dv = typeof b.dv === 'string' && /^[a-z0-9]{12}$/.test(b.dv) ? b.dv : '';

    if (op === 'hb') return this.beat(b, now);

    if (op === 'signup') {
      if (!NAME_RE.test(name)) return json({ e: 'name' }, 400);
      if (!PIN_RE.test(b.pin || '')) return json({ e: 'pin' }, 400);
      const ip = await this.ip(request);
      if (ip.s.length >= IP_SIGNUPS) return json({ e: 'slow' }, 429);
      if (await st.get(key)) return json({ e: 'taken' }, 409);
      const salt = rand(16), token = rand(24);
      const rec = { name, salt, hash: await pinHash(b.pin, salt), toks: [await sha(token)], data: { ...cleanData(b.data), nm: name }, fails: 0, lock: 0, made: now, at: now, act: dv };
      rec.lid = rand(8); this.live.set(key, now);
      await this.log(rec, t => [{ t, k: 'new', d: 0, b: rec.data.bank, x: '', v: devOf(request) }]);
      await st.put(key, rec);
      ip.s.push(now); await this.ipPut(ip);
      return json({ ok: 1, name, token, data: rec.data });
    }

    if (op === 'login') {
      const ip = await this.ip(request);
      if (ip.f.length >= IP_FAILS) return json({ e: 'locked', wait: 60 }, 429);
      const rec = PIN_RE.test(b.pin || '') && await st.get(key);
      if (!rec) { ip.f.push(now); await this.ipPut(ip); return json({ e: 'wrong' }, 401); }
      if (rec.lock > now) return json({ e: 'locked', wait: Math.ceil((rec.lock - now) / 60000) }, 429);
      if (!same(await pinHash(b.pin, rec.salt), rec.hash)) {
        ip.f.push(now); await this.ipPut(ip);
        rec.fails = (rec.fails || 0) + 1;
        if (rec.fails >= MAX_FAILS) { rec.fails = 0; rec.lock = now + LOCK_MS; }
        await st.put(key, rec);
        return rec.lock > now ? json({ e: 'locked', wait: 15 }, 429) : json({ e: 'wrong', left: MAX_FAILS - rec.fails }, 401);
      }
      const token = rand(24);
      rec.act = dv;
      rec.fails = 0; rec.lock = 0; rec.toks = [await sha(token), ...(rec.toks || [])].slice(0, DEVICES);
      await this.log(rec, t => [{ t, k: 'in', d: 0, b: (rec.data && rec.data.bank) | 0, x: '', v: devOf(request) }]);
      await st.put(key, rec);
      this.live.set(key, now);
      return json({ ok: 1, name: rec.name, token, data: { ...rec.data, nm: rec.name } });
    }

    // everything else needs a signed-in device
    const th = typeof b.token === 'string' && b.token.length === 48 ? await sha(b.token) : '';
    const mine = r => r && th && (r.toks || []).some(t => same(t, th));
    let k = key, rec = await st.get(key);
    // a device still using an old account name finds the account under its new name
    if (!mine(rec)) { const mv = await st.get('m:' + name.toLowerCase()); if (typeof mv === 'string') { const r2 = await st.get(mv); if (mine(r2)) { k = mv; rec = r2; } } }
    if (!mine(rec)) return json({ e: 'auth' }, 401);
    const mineNow = !rec.act || rec.act === dv;
    if (op === 'load') {
      if (dv && rec.act !== dv) { rec.act = dv; await st.put(k, rec); }
      this.live.set(k, now);
      return json({ ok: 1, name: rec.name, data: { ...rec.data, nm: rec.name } });
    }
    // "am I still the device in use?"; idle: the other one hasn't been on screen for a while
    if (op === 'check') {
      if (mineNow) {
        this.live.set(k, now);
        // copies of the game from before the friends list don't say where the player is, and get the old short answer
        if (![0, 1, 2, 3].includes(b.s)) return json({ ok: 1 });
        if (rec.lid) this.mark(rec.lid, dv, now, b.s);
        return json({ ok: 1, ...(await this.news(rec, now)) });
      }
      return json({ e: 'other', idle: now - this.heard(k, rec) > IDLE_MS ? 1 : 0 }, 409);
    }
    // the device in use was put away: another one may carry on right away
    if (op === 'away') { if (mineNow) { this.live.delete(k); if (rec.lid) this.mark(rec.lid, dv, 0); } return json({ ok: 1 }); }
    if (['fr', 'fsr', 'fsp', 'fadd', 'fok', 'fno', 'fdel', 'fph', 'finv', 'finr'].includes(op)) return this.friendOp(op, b, k, rec, now);
    if (op === 'others') {
      const n = rec.toks.length - 1;
      rec.toks = rec.toks.filter(t => same(t, th)); rec.act = dv;
      await this.log(rec, t => [{ t, k: 'oth1', d: 0, b: (rec.data && rec.data.bank) | 0, x: '', v: devOf(request) }]);
      await st.put(k, rec);
      return json({ ok: 1, n });
    }
    if (op === 'save') {
      // a copy of the game from before this rule has no id: it has to sign in again
      if (!mineNow) return dv ? json({ e: 'other' }, 409) : json({ e: 'auth' }, 401);
      if (dv) rec.act = dv;
      this.live.set(k, now);
      const nd = { ...cleanData(b.data), nm: rec.name };
      // tips already seen are never forgotten: a phone or app that was left open with older data can't bring them back
      const oldTp = rec.data && rec.data.st && rec.data.st.tp;
      if (oldTp && nd.st) { const tp = { ...oldTp, ...nd.st.tp }; nd.st.tp = Object.fromEntries(Object.keys(tp).slice(0, 60).map(x => [x, 1])); }
      await this.log(rec, t => historyOf(rec, nd, b, devOf(request), t));
      rec.data = nd; rec.at = now; await st.put(k, rec); return json({ ok: 1, name: rec.name });
    }
    if (op === 'logout') { if (mineNow) { this.live.delete(k); if (rec.lid) this.mark(rec.lid, dv, 0); } rec.toks = rec.toks.filter(t => !same(t, th)); await st.put(k, rec); return json({ ok: 1 }); }

    // changing the account name or the PIN asks for the PIN again, with the same pause after wrong tries
    if (op === 'rename' || op === 'pin') {
      const ip = await this.ip(request);
      if (ip.f.length >= IP_FAILS) return json({ e: 'locked', wait: 60 }, 429);
      if (rec.lock > now) return json({ e: 'locked', wait: Math.ceil((rec.lock - now) / 60000) }, 429);
      if (!PIN_RE.test(b.pin || '') || !same(await pinHash(b.pin, rec.salt), rec.hash)) {
        ip.f.push(now); await this.ipPut(ip);
        rec.fails = (rec.fails || 0) + 1;
        if (rec.fails >= MAX_FAILS) { rec.fails = 0; rec.lock = now + LOCK_MS; }
        await st.put(k, rec);
        return rec.lock > now ? json({ e: 'locked', wait: 15 }, 429) : json({ e: 'wrongpin', left: MAX_FAILS - rec.fails }, 401);
      }
      rec.fails = 0;
      if (op === 'pin') {
        if (!PIN_RE.test(b.np || '')) return json({ e: 'pin' }, 400);
        rec.salt = rand(16); rec.hash = await pinHash(b.np, rec.salt); rec.at = now;
        await this.log(rec, t => [{ t, k: 'pin', d: 0, b: (rec.data && rec.data.bank) | 0, x: '', v: devOf(request) }]);
        await st.put(k, rec);
        return json({ ok: 1, name: rec.name });
      }
      const nn = cleanName(b.nn), nk = 'u:' + nn.toLowerCase();
      if (!NAME_RE.test(nn)) return json({ e: 'name' }, 400);
      if (nk !== k && await st.get(nk)) return json({ e: 'taken' }, 409);
      { const was = rec.name; await this.log(rec, t => [{ t, k: 'ren', d: 0, b: (rec.data && rec.data.bank) | 0, x: was, v: devOf(request) }]); }
      rec.name = nn; rec.at = now; if (rec.data) rec.data.nm = nn;
      if (nk !== k) {
        rec.olds = [k, ...(rec.olds || []).filter(o => o !== nk)].slice(0, 5);
        await st.put(nk, rec);
        await st.delete(k);
        if (rec.lid) await st.put('id:' + rec.lid, nk);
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
    const day = dayOf(now), sk = who ? 'st:' + who.toLowerCase() : 'g:' + b.gid;
    const r = (await st.get(sk)) || { first: now, visits: 0, days: 0, ms: 0 };
    const last = this.sess.get(b.sid) || (r.sid === b.sid ? r.last : 0);
    if (b.ev === 'ping' && last && now - last < 30e3) return json({ ok: 1 }); // too soon, ignore
    const add = last ? Math.max(0, Math.min(now - last, GAP_MAX)) : 0;
    if (b.ev === 'hide') this.sess.delete(b.sid); else this.sess.set(b.sid, now);
    if (this.sess.size > 20000) this.sess.delete(this.sess.keys().next().value);
    if (who) r.n = who;
    r.sid = b.ev === 'hide' ? '' : b.sid;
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

  // ---------- the owner's private page: a list of players, and one player's history. Reading only: nothing on it changes an account ----------
  async statsPage(u, request) {
    const nope = () => new Response('Not found', { status: 404 });
    if (!(await sha(u.searchParams.get('k') || '') === STATS_KEY)) return nope();
    const st = this.state.storage, now = Date.now(), K = encodeURIComponent(u.searchParams.get('k'));
    const esc = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const fmt = (t, o) => new Intl.DateTimeFormat('en-US', { timeZone: TZ, ...o }).format(t);
    const dur = ms => { const m = Math.round((ms || 0) / 60000); return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + (m % 60) + ' min'; };
    const num = n => Number(n || 0).toLocaleString('en-US'), sgn = n => (n > 0 ? '+' : n < 0 ? '−' : '') + num(Math.abs(n));
    const many = (n, w) => num(n) + ' ' + w + (n === 1 ? '' : 's');
    const today = dayOf(now), yest = dayOf(now - 864e5);
    const clock = t => fmt(t, { hour: 'numeric', minute: '2-digit' });
    const dayName = t => { const d = dayOf(t); return (d === today ? 'Today · ' : d === yest ? 'Yesterday · ' : '') + fmt(t, { weekday: 'short', month: 'short', day: 'numeric' }); };
    const ago = t => { if (!t) return 'No visits yet'; const m = Math.floor((now - t) / 60000); return m < 5 ? 'Playing now' : m < 60 ? m + ' min ago' : dayOf(t) === today ? 'Today, ' + clock(t) : dayOf(t) === yest ? 'Yesterday, ' + clock(t) : fmt(t, { month: 'short', day: 'numeric' }); };
    const dateName = d => fmt(Date.parse(d + 'T17:00:00Z'), { weekday: 'short', month: 'short', day: 'numeric' });
    let keep = ''; // while the page is open, each view keeps it open a little longer
    const page = (title, body, script = '') => new Response(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title><style>
*{box-sizing:border-box}body{font:16px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;background:#0b1126;color:#eef1fb}main{max-width:860px;margin:0 auto;padding:20px 16px 60px}
h1{font-size:26px;margin:0;color:#ffd977}h2{font-size:18px;margin:30px 0 10px;color:#ffd977}a{color:inherit;text-decoration:none}.m{color:#a9b3d4;font-size:14px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-top:16px}.tile{background:#151d3d;border:1px solid #2a3564;border-radius:12px;padding:12px 14px}.tile b{display:block;font-size:22px}.tile span{color:#a9b3d4;font-size:13px}
input{width:100%;font:inherit;font-size:17px;padding:13px 16px;border-radius:12px;border:1px solid #3b4980;background:#151d3d;color:#fff}input::placeholder{color:#8e99c0}
.p{display:flex;align-items:center;gap:12px;background:#151d3d;border:1px solid #2a3564;border-radius:12px;padding:13px 16px;margin-top:8px}.p:hover,.p:focus-visible{border-color:#ffd977}.p .n{flex:1;min-width:0}.p .n b{font-size:17px}.p .c{text-align:right;white-space:nowrap}.p i{color:#ffd977;font-style:normal;font-size:22px}
.back{display:inline-block;padding:10px 16px;border:1px solid #3b4980;border-radius:12px;background:#151d3d;margin-bottom:16px}
.box{border-radius:12px;padding:14px 16px;border:1px solid;margin-top:12px}.good{background:#10301f;border-color:#2f7a50}.bad{background:#3a1620;border-color:#a8414f}.info{background:#151d3d;border-color:#2a3564}
.days{display:grid;grid-template-columns:repeat(7,1fr);gap:6px}.dd{background:#151d3d;border:1px solid #2a3564;border-radius:10px;padding:8px 2px;text-align:center;font-size:12px;color:#a9b3d4}.dd b{display:block;font-size:15px;color:#67708f}.dd.y{background:#10301f;border-color:#2f7a50}.dd.y b{color:#8ff0b5}
.f{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:6px}.f button{font:inherit;font-size:15px;padding:9px 15px;border-radius:99px;border:1px solid #3b4980;background:#151d3d;color:#eef1fb;cursor:pointer}.f button.on{background:#ffd977;border-color:#ffd977;color:#1b1500;font-weight:600}
h3{font-size:14px;color:#a9b3d4;margin:20px 0 6px;font-weight:600}.e{display:flex;gap:12px;padding:11px 14px;background:#151d3d;border:1px solid #2a3564;border-radius:12px;margin-top:6px}.e.w{background:#3a1620;border-color:#a8414f}.e .ic{font-size:20px;width:26px;text-align:center}.e .tx{flex:1;min-width:0}.e .tx small{display:block;color:#a9b3d4;font-size:13px}.e .am{text-align:right;white-space:nowrap}.e .am small{display:block;color:#a9b3d4;font-size:13px}.up{color:#8ff0b5}.dn{color:#ff9aa5}
table{border-collapse:collapse;width:100%;font-size:14px}th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #2a3564;vertical-align:top}th{color:#a9b3d4;font-weight:600}.sc{overflow-x:auto;background:#151d3d;border:1px solid #2a3564;border-radius:12px}td:first-child{white-space:nowrap}@media(max-width:520px){.days{gap:4px}.dd{font-size:11px;padding:7px 0;white-space:nowrap}.dd b{font-size:12.5px;letter-spacing:-.2px}}.top{float:right;margin:0}button{font:inherit}.top button{padding:9px 15px;border:1px solid #3b4980;border-radius:12px;background:#151d3d;color:#eef1fb;cursor:pointer}.door{max-width:360px;margin:8vh auto 0;text-align:center}.door .lk{font-size:40px}.door .lb{display:block;text-align:left;margin-top:14px;color:#a9b3d4;font-size:14px}.door .pn{margin-top:5px;text-align:center;letter-spacing:8px;font-size:22px}.door>button{width:100%;margin:18px 0;min-height:50px;border:0;border-radius:12px;background:#ffd977;color:#1b1500;font-weight:700;font-size:17px;cursor:pointer}[hidden]{display:none!important}
</style></head><body><main>${body}</main>${script ? '<script>' + script + '</script>' : ''}</body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', ...(keep ? { 'set-cookie': keep } : {}) } });

    // ----- the PIN: chosen on the first visit, then asked for whenever the page has been closed or left alone -----
    const own = (await st.get('own')) || {}, home = '/stats?k=' + K, cookie = (v, age) => `jh_own=${v}; Path=/stats; HttpOnly; Secure; SameSite=Strict; Max-Age=${age}`;
    if (own.reset !== OWN_RESET) { for (const x of Object.keys(own)) delete own[x]; own.reset = OWN_RESET; }
    const tok = (/(?:^|;\s*)jh_own=([a-f0-9]{48})(?:;|$)/.exec(request.headers.get('Cookie') || '') || [])[1], th = tok ? await sha(tok) : '';
    own.ses = (own.ses || []).filter(x => x.e > now);
    const here = th && own.ses.find(x => same(x.h, th));
    const go = (to, c) => new Response(null, { status: 303, headers: { location: to, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', ...(c ? { 'set-cookie': c } : {}) } });
    const setPin = async pin => { own.salt = rand(16); own.hash = await pinHash(pin, own.salt); };
    const open = async () => { const t = rand(24); own.ses = [{ h: await sha(t), e: now + OWN_OPEN }, ...own.ses].slice(0, 4); own.fails = 0; own.lock = 0; await st.put('own', own); return cookie(t, OWN_OPEN / 1000); };
    const field = (n, l, ac, f) => `<label class="lb">${l}<input class="pn" name="${n}" type="password" inputmode="numeric" pattern="[0-9]*" minlength="4" maxlength="8" required autocomplete="${ac}"${f ? ' autofocus' : ''}></label>`;
    const door = (h, sub, op, fields, btn, err, foot = '') => page('JACK ½ players', `<form class="door" method="post" action="${home}"><div class="lk">🔒</div><h1>${h}</h1><p class="m">${sub}</p>${err ? `<div class="box bad" role="alert">${err}</div>` : ''}<input type="hidden" name="op" value="${op}">${fields}<button>${btn}</button>${foot}</form>`);
    const askPin = err => door('Enter your PIN', 'This page is only for you.', 'pin', field('pin', 'PIN', 'current-password', 1), 'Open', err);
    const newPin = err => door('Choose a PIN', 'Pick 4 to 8 numbers. You’ll type them to open this page. Use a different PIN from your game account.', 'set', field('pin', 'New PIN', 'new-password', 1) + field('pin2', 'Type it again', 'new-password'), 'Save PIN', err);
    const chgPin = err => door('Change your PIN', 'Pick 4 to 8 numbers.', 'chg', field('old', 'PIN you use now', 'current-password', 1) + field('pin', 'New PIN', 'new-password') + field('pin2', 'Type the new PIN again', 'new-password'), 'Save new PIN', err, `<a class="back" href="${home}">← Back</a>`);
    const waits = () => `Too many wrong tries. Please wait ${Math.ceil((own.lock - now) / 60000)} minutes.`;
    const tryPin = async v => { if (own.lock > now) return waits(); if (same(await pinHash(v, own.salt), own.hash)) return ''; own.fails = (own.fails || 0) + 1; if (own.fails >= MAX_FAILS) { own.fails = 0; own.lock = now + LOCK_MS; } await st.put('own', own); return own.lock > now ? waits() : `That PIN is wrong. ${many(MAX_FAILS - own.fails, 'try').replace('trys', 'tries')} left.`; };
    if (request.method === 'POST') {
      const body = await request.text(), f = new URLSearchParams(body.length < 500 ? body : ''), op = f.get('op'), v = f.get('pin') || '', OK = /^\d{4,8}$/;
      const bad = !OK.test(v) ? 'Use only numbers, 4 to 8 of them.' : v !== f.get('pin2') ? 'The two PINs don’t match.' : /^(\d)\1+$/.test(v) || '0123456789'.includes(v) || '9876543210'.includes(v) ? 'That one is too easy to guess. Please pick another.' : '';
      if (op === 'set' && !own.hash) { if (bad) return newPin(bad); await setPin(v); return go(home, await open()); }
      if (op === 'pin' && own.hash) { const e = await tryPin(v); return e ? askPin(e) : go(home, await open()); }
      if (op === 'chg' && here) { const e = bad || await tryPin(f.get('old') || ''); if (e) return chgPin(e); await setPin(v); own.ses = []; return go(home, await open()); }
      if (op === 'lock') { own.ses = own.ses.filter(x => x !== here); await st.put('own', own); return go(home, cookie('', 0)); }
      return go(home);
    }
    if (!own.hash) return newPin();
    if (!here) return askPin();
    if (here.e - now < OWN_OPEN - 60e3) { here.e = now + OWN_OPEN; await st.put('own', own); }
    keep = cookie(tok, OWN_OPEN / 1000);
    if (u.searchParams.has('pin')) return chgPin();
    const lockBtn = `<form class="top" method="post" action="${home}"><input type="hidden" name="op" value="lock"><button>🔒 Lock</button></form>`;

    // ----- one player -----
    if (u.searchParams.has('p')) {
      const rec = await st.get('u:' + cleanName(u.searchParams.get('p')).toLowerCase());
      if (!rec) return nope();
      const d = rec.data || {}, dy = (d.alb && d.alb.day) || {}, iv = (d.alb && d.alb.inv) || {}, act = (await st.get('st:' + rec.name.toLowerCase())) || {};
      const log = ((rec.lid && await st.get('log:' + rec.lid)) || []).slice();
      if (rec.ses) log.push(rec.ses);
      const TB = { 100: 'Beginner', 250: 'Expert', 500: 'High Roller', 1000: 'VIP Room' }, PK = { t1: 'Common', t2: 'Rare', t3: 'Legendary', ta: 'Archive', ta2: 'Archive Plus', c: 'Common', r: 'Rare', l: 'Legendary' };
      const AC = { grad: 'Card School', first: 'Winner', bj: 'Twenty-One', half: 'Jack and a Half', allin: 'All In & Alive', bluff: 'Poker Face', streak: 'Hot Streak', shark: 'Card Shark', boom: 'Boom!', clean: 'Table Cleaner', tour: 'World Tour', pot: 'Big Win', roller: 'High Roller', marathon: 'Marathon', collect: 'Collector', loyal: 'Loyal Player' };
      const packs = x => (x || '').split('+').map(y => /^([crl])(\d+)$/.exec(y)).filter(Boolean).map(y => (y[2] > 1 ? y[2] + ' ' : '') + PK[y[1]] + ' pack' + (y[2] > 1 ? 's' : '')).join(' and ');
      // each kind of line: icon, filter group, words
      const say = e => { const x = e.x || ''; switch (e.k) {
        case 'day': { const [n, on, pk] = x.split('|'), p = packs(pk); return ['🎁', 'day', `Daily reward: Day ${n}`, [p ? 'Also got ' + p : '', on && on !== dayOf(e.t) ? `Counted for ${dateName(on)} on the player’s device` : ''].filter(Boolean).join(' · ')]; }
        case 'whl': return ['🎡', 'whl', 'Lucky Wheel prize' + (x ? ': ' + (x.startsWith('du') ? x.slice(2) + ' Stardust' : (PK[x] || '') + ' pack') : ''), ''];
        case 'whb': return ['🎡', 'whl', 'Bought an extra wheel spin', ''];
        case 'pk': return ['🃏', 'pk', `Bought a ${PK[x] || ''} sticker pack`, ''];
        case 'pkr': return ['🃏', 'pk', `Put back a ${PK[x] || ''} sticker pack, chips returned`, ''];
        case 'pko': return ['🃏', 'pk', `Opened a free ${PK[x] || ''} sticker pack`, ''];
        case 'alb': return ['📒', 'oth', 'Finished a sticker album', ''];
        case 'ach': { const [a, l] = x.split(':'); return ['🏅', 'oth', `Achievement: ${AC[a] || 'unlocked'}`, l ? 'Level ' + l : '']; }
        case 'les': return ['🎓', 'oth', 'Finished one of Jackie’s lessons', ''];
        case 'rf': return ['♻️', 'oth', 'Ran out of chips: free refill', ''];
        case 'tb': { const [m, a] = x.split(':'); return ['🎲', 'tb', (x ? (TB[a] || 'Table') + (m === 'hs' ? ' (High Stakes)' : '') : 'Table play') + (e.d > 0 ? ': won chips' : e.d < 0 ? ': lost chips' : ''), many(e.h, 'hand') + ' finished' + (e.e - e.t > 90e3 ? ' · until ' + clock(e.e) : '')]; }
        case 'syn': return ['⚠️', 'chk', 'A second device had an older chip count', `The account had ${num(x)}. This device still had ${num(e.b)}, and that number was kept.`];
        case 'oth': return ['⚠️', 'chk', 'Chips changed with no reward or hand to explain it', ''];
        case 'new': return ['✨', 'acc', 'Account created', '']; case 'in': return ['🔑', 'acc', 'Logged in', ''];
        case 'pin': return ['🔑', 'acc', 'Changed the PIN', '']; case 'oth1': return ['🔑', 'acc', 'Logged out all other devices', '']; case 'ren': return ['✏️', 'acc', 'Changed the account name', 'It was ' + x];
        case 'beg': { const [n, on] = x.split('|'); return ['📌', 'acc', 'History starts here', on ? `Last daily reward before this: Day ${n}, ${dateName(on)}` : 'No daily reward claimed before this']; }
        default: return ['•', 'oth', 'Other', '']; } };
      // the daily reward check: two claims on days in a row must also be two reward numbers in a row
      const cl = log.filter(e => e.k === 'day' || e.k === 'beg').map(e => { const [n, on] = (e.x || '').split('|'); return { n: +n, on, beg: e.k === 'beg' }; }).filter(c => c.on), skip = [], twice = [];
      const next = on => new Date(Date.parse(on + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);
      for (let i = 1; i < cl.length; i++) { const a = cl[i - 1], b = cl[i]; if (b.on === a.on) { if (!b.beg) twice.push(b); } else if (b.on === next(a.on) && b.n !== a.n % 30 + 1) skip.push([a, b]); }
      const claims = cl.filter(c => !c.beg), by = {}; for (const c of cl) by[c.on] = c.n;
      const probs = [...skip.map(([a, b]) => `Went from Day ${a.n} (${dateName(a.on)}) to Day ${b.n} (${dateName(b.on)}). It should have been Day ${a.n % 30 + 1}.`), ...twice.map(b => `Claimed twice for ${dateName(b.on)}.`)];
      const cal = []; for (let i = 13; i >= 0; i--) { const t = now - i * 864e5, k = dayOf(t); cal.push(`<div class="dd${by[k] ? ' y' : ''}">${fmt(t, { month: 'short', day: 'numeric' })}<b>${by[k] ? 'Day ' + by[k] : '–'}</b></div>`); }
      const rows = []; let cur = ''; const odd = log.filter(e => e.k === 'syn' || e.k === 'oth').length;
      for (const e of log.slice().reverse().sort((a, b) => (b.e || b.t) - (a.e || a.t))) {
        const [ic, g, t, sub] = say(e), dn = dayName(e.t); if (dn !== cur) { cur = dn; rows.push(`<h3>${dn}</h3>`); }
        rows.push(`<div class="e${g === 'chk' ? ' w' : ''}" data-g="${g}"><div class="ic">${ic}</div><div class="tx">${esc(t)}<small>${[clock(e.t), e.v, sub].filter(Boolean).map(esc).join(' · ')}</small></div><div class="am">${e.d ? `<b class="${e.d > 0 ? 'up' : 'dn'}">${sgn(e.d)}</b>` : ''}<small>${num(e.b)} chips</small></div></div>`);
      }
      const F = [['', 'Everything'], ['day', '🎁 Daily rewards'], ['whl', '🎡 Wheel'], ['tb', '🎲 Tables'], ['pk', '🃏 Packs'], ['oth', '🏅 Bonuses'], ['acc', '🔑 Account'], ['chk', '⚠️ To check' + (odd ? ` (${odd})` : '')]];
      const tile = (b, s) => `<div class="tile"><b>${b}</b><span>${s}</span></div>`;
      return page(esc(rec.name) + ' · JACK ½', `${lockBtn}<a class="back" href="/stats?k=${K}">← All players</a><h1>${esc(rec.name)}</h1><div class="m">Joined ${fmt(rec.made, { month: 'short', day: 'numeric', year: 'numeric' })} · Last seen: ${ago(act.last)} · ${dur(act.ms)} played</div>
<div class="tiles">${tile(num(d.bank), 'chips now')}${tile(dy.l ? 'Day ' + dy.s : '–', dy.l ? 'last daily reward, ' + dateName(dy.l) : 'no daily reward yet')}${tile(num(d.st && d.st.h), 'hands played')}${tile(num((iv.c | 0) + (iv.r | 0) + (iv.l | 0)), 'free packs not opened')}</div>
<h2>Daily rewards, last 14 days</h2><div class="days">${cal.join('')}</div>${probs.length ? `<div class="box bad"><b>Something to look at</b><br>${probs.map(esc).join('<br>')}</div>` : claims.length ? '<div class="box good">No skipped or repeated rewards.</div>' : '<div class="box info">No daily reward claimed since the history started.</div>'}
<h2>History</h2><div class="f" id="f">${F.map(([g, t], i) => `<button data-f="${g}" class="${i ? '' : 'on'}">${t}</button>`).join('')}</div><div id="l">${rows.join('') || '<div class="box info">Nothing recorded yet. The history starts the next time this player plays.</div>'}</div><div class="box info" id="no" hidden>Nothing of this kind yet.</div>`,
      `document.getElementById('f').onclick=function(ev){var b=ev.target.closest('button');if(!b)return;this.querySelectorAll('button').forEach(function(x){x.classList.toggle('on',x===b)});var f=b.dataset.f,h=null,any=false;[].forEach.call(document.getElementById('l').children,function(x){if(x.tagName==='H3'){h=x;x.hidden=true}else if(x.dataset.g){x.hidden=!!f&&x.dataset.g!==f;if(!x.hidden){any=true;if(h)h.hidden=false}}});document.getElementById('no').hidden=any}`);
    }

    // ----- all players -----
    const days = [];
    for (let i = 0; i < 30; i++) { const k = dayOf(now - i * 864e5); const d = await st.get('day:' + k); days.push([k, d || { a: {}, g: {}, v: 0, ms: 0 }]); }
    const sum = n => { const a = new Set(), g = new Set(); let ms = 0; for (const [, d] of days.slice(0, n)) { Object.keys(d.a).forEach(x => a.add(x)); Object.keys(d.g).forEach(x => g.add(x)); ms += d.ms; } return { a: a.size, g: g.size, ms }; };
    const acts = new Map([...(await st.list({ prefix: 'st:' }))].map(([k, v]) => [k.slice(3), v]));
    const signed = [...(await st.list({ prefix: 'u:' })).values()].map(r => ({ r, a: acts.get(r.name.toLowerCase()) || {} })).sort((x, y) => (y.a.last || y.r.at || 0) - (x.a.last || x.r.at || 0));
    const guests = [...(await st.list({ prefix: 'g:' })).values()];
    const tile = (t, o) => `<div class="tile"><b>${num(o.a + o.g)}</b><span>${t}<br>${o.a} with an account, ${o.g} guests<br>${dur(o.ms)} played</span></div>`;
    const list = signed.map(({ r, a }) => { const dy = (r.data && r.data.alb && r.data.alb.day) || {}; return `<a class="p" href="/stats?k=${K}&amp;p=${encodeURIComponent(r.name)}" data-n="${esc(r.name.toLowerCase())}"><div class="n"><b>${esc(r.name)}</b><div class="m">${ago(a.last)} · ${dur(a.ms)} played</div></div><div class="c"><b>${num(r.data && r.data.bank)}</b><div class="m">${dy.l ? 'Reward Day ' + dy.s : 'No rewards yet'}</div></div><i>›</i></a>`; }).join('');
    const drows = days.slice(0, 14).map(([k, d]) => `<tr><td>${dateName(k)}</td><td>${Object.keys(d.a).length}</td><td>${Object.keys(d.g).length}</td><td>${dur(d.ms)}</td><td>${Object.keys(d.a).map(esc).join(', ')}</td></tr>`).join('');
    return page('JACK ½ players', `${lockBtn}<h1>JACK ½ players</h1><div class="m">Updated ${clock(now)}, Toronto time. This page only shows things. It can’t change anyone’s account.</div>
<h2>Accounts (${signed.length})</h2><input id="q" type="search" placeholder="Type a player’s name" autocomplete="off" autocapitalize="off" spellcheck="false"><div id="l">${list || '<div class="box info">No accounts yet.</div>'}</div><div class="box info" id="no" hidden>No player with that name.</div>
<h2>How many people play</h2><div class="tiles">${tile('today', sum(1))}${tile('last 7 days', sum(7))}${tile('last 30 days', sum(30))}<div class="tile"><b>${num(guests.length)}</b><span>guest devices, all time<br>${dur(guests.reduce((t, g) => t + (g.ms || 0), 0))} played</span></div></div>
<h2>Day by day</h2><div class="sc"><table><tr><th>Day</th><th>Accounts</th><th>Guests</th><th>Time played</th><th>Who</th></tr>${drows}</table></div><p><a class="back" style="margin-top:24px" href="${home}&amp;pin=1">🔑 Change this page’s PIN</a></p>`,
    `document.getElementById('q').oninput=function(){var v=this.value.trim().toLowerCase(),any=false;document.querySelectorAll('.p').forEach(function(x){x.hidden=x.dataset.n.indexOf(v)<0;if(!x.hidden)any=true});document.getElementById('no').hidden=any}`);
  }
}
