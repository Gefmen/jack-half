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
    if (url.pathname.startsWith('/api/')) {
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
    if (request.method !== 'POST') return json({ e: 'method' }, 405);
    const op = new URL(request.url).pathname.slice(5);
    let b;
    try {
      const t = await request.text();
      if (t.length > MAX_BODY) return json({ e: 'big' }, 413);
      b = JSON.parse(t);
    } catch { return json({ e: 'bad' }, 400); }
    if (!b || typeof b !== 'object') return json({ e: 'bad' }, 400);
    const name = cleanName(b.name), key = 'u:' + name.toLowerCase();
    const st = this.state.storage, now = Date.now();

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
}
