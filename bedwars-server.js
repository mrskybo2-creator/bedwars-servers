// Bed War Blocks lobby server (stage 1). Run: npm i ws@8 && node bedwars-server.js
// Covers accounts, friends, invites, rooms, matchmaking, reconnect. It does NOT simulate matches yet.
const { WebSocketServer } = require('ws');
const crypto = require('crypto');
const fs = require('fs');

const PORT = +process.env.PORT || 8080;
const DB = process.env.DB || 'bedwars-db.json';
const GRACE = +process.env.GRACE || 60000;
const FFA_TIME = +process.env.FFA_TIME || 300000;
const TEAMS = ['red', 'blue', 'green', 'yellow', 'purple'];
const SIZES = [2, 4, 8, 10];

const users = new Map();   // id -> user
const rooms = new Map();   // code -> room
try {
  for (const u of JSON.parse(fs.readFileSync(DB, 'utf8')))
    users.set(u.id, { ...u, friends: new Set(u.friends), requests: new Set(u.requests) });
} catch (e) { if (e.code !== 'ENOENT') throw e; }

function save() {
  const data = [...users.values()].map(u => ({ id: u.id, name: u.name, token: u.token, friends: [...u.friends], requests: [...u.requests] }));
  fs.writeFileSync(DB + '.tmp', JSON.stringify(data));
  fs.renameSync(DB + '.tmp', DB);
}
const send = (u, msg) => { if (u && u.ws && u.ws.readyState === 1) u.ws.send(JSON.stringify(msg)); };
const brief = id => { const u = users.get(id); return { id, name: u.name, online: !!u.ws }; };
const sendFriends = u => send(u, { t: 'friends', friends: [...u.friends].map(brief), requests: [...u.requests].map(brief) });
const notifyFriends = u => u.friends.forEach(id => sendFriends(users.get(id)));

function sendRoom(r) {
  const msg = { t: 'room', code: r.code, host: r.host, max: r.max, mode: r.mode, public: r.public, started: r.started,
    players: [...r.players].map(([id, p]) => ({ ...brief(id), team: p.team, ready: p.ready })) };
  r.players.forEach((_, id) => send(users.get(id), msg));
}
function smallestTeam(r) {
  const count = t => [...r.players.values()].filter(p => p.team === t).length;
  return TEAMS.reduce((a, b) => (count(b) < count(a) ? b : a));
}
function leave(u) {
  const r = rooms.get(u.room);
  u.room = null;
  if (!r) return;
  r.players.delete(u.id);
  if (r.match) r.match.p.delete(u.id);
  if (!r.players.size) return rooms.delete(r.code);
  if (r.host === u.id) r.host = r.players.keys().next().value;
  sendRoom(r);
}
function join(u, r) {
  if (!r) return 'Room not found';
  if (r.players.has(u.id)) return;
  if (r.started) return 'Match already started';
  if (r.players.size >= r.max) return 'Room is full';
  leave(u);
  r.players.set(u.id, { team: smallestTeam(r), ready: false });
  u.room = r.code;
  sendRoom(r);
}
function create(u, max, isPublic, mode) {
  let code;
  do code = crypto.randomBytes(3).toString('hex').toUpperCase(); while (rooms.has(code));
  const r = { code, host: u.id, max: SIZES.includes(max) ? max : 10, public: isPublic, mode: mode === 'ffa' ? 'ffa' : 'bedwars', started: false, players: new Map(), banned: new Set() };
  rooms.set(code, r);
  join(u, r);
  return r;
}

const player = u => { const r = rooms.get(u.room); return r && r.match && r.match.p.get(u.id); };
const tell = (r, msg) => r.players.forEach((_, id) => send(users.get(id), msg));
const spawnAt = i => { const a = (i / 10) * Math.PI * 2; return { x: Math.cos(a) * 3.5 + 0.5, y: 1, z: Math.sin(a) * 3.5 + 0.5 }; };
const startMsg = (r, id) => ({ t: 'ffa_start', you: id, players: [...r.match.p].map(([pid, s]) => ({ id: pid, name: users.get(pid).name, x: s.x, y: s.y, z: s.z, dead: s.dead })) });
function startFFA(r) {
  const now = Date.now();
  r.match = { end: now + FFA_TIME, p: new Map() };
  [...r.players.keys()].forEach((id, i) => r.match.p.set(id, { ...spawnAt(Math.floor(i * 10 / r.players.size)), slot: i, yaw: 0, hp: 20, k: 0, d: 0, dead: false, back: 0, safe: now + 2000, moved: now, attacked: 0, hitAt: 0, by: null }));
  r.players.forEach((_, id) => send(users.get(id), startMsg(r, id)));
}
function kill(r, id, by) {
  const s = r.match.p.get(id), k = by && r.match.p.get(by);
  if (s.dead) return;
  Object.assign(s, { dead: true, hp: 0, d: s.d + 1, back: Date.now() + 3000, by: null });
  if (k && k !== s) k.k++;
}
function tickFFA(r, now) {
  const m = r.match;
  m.p.forEach(s => { if (s.dead && now >= s.back) Object.assign(s, spawnAt(Math.floor(Math.random() * 10)), { dead: false, hp: 20, safe: now + 2000, moved: now }); });
  const list = [...m.p].map(([id, s]) => ({ id, name: users.get(id).name, x: s.x, y: s.y, z: s.z, yaw: s.yaw, hp: s.hp, k: s.k, d: s.d, dead: s.dead }));
  tell(r, { t: 'ffa_state', left: Math.max(0, m.end - now), players: list });
  if (now < m.end && m.p.size > 1) return;
  const rank = list.sort((a, b) => b.k - a.k || a.d - b.d);
  const draw = rank.length > 1 && rank[0].k === rank[1].k && rank[0].d === rank[1].d;
  tell(r, { t: 'ffa_end', winner: draw || !rank.length ? null : rank[0].name, rank });
  r.match = null; r.started = false;
  r.players.forEach(p => (p.ready = false));
  sendRoom(r);
}
setInterval(() => { const now = Date.now(); rooms.forEach(r => r.match && tickFFA(r, now)); }, 100);

const actions = {
  search(u, m) {
    const q = String(m.q || '').toLowerCase();
    if (q.length < 2) return 'Type at least 2 characters';
    send(u, { t: 'results', users: [...users.values()].filter(o => o !== u && (o.id === q || o.name.toLowerCase().startsWith(q))).slice(0, 10).map(o => brief(o.id)) });
  },
  friend_request(u, m) {
    const o = users.get(m.to);
    if (!o || o === u) return 'Player not found';
    if (u.friends.has(o.id)) return 'Already friends';
    o.requests.add(u.id); save(); sendFriends(o);
  },
  friend_accept(u, m) {
    if (!u.requests.delete(m.from)) return 'No such request';
    const o = users.get(m.from);
    u.friends.add(o.id); o.friends.add(u.id); save(); sendFriends(u); sendFriends(o);
  },
  friend_reject(u, m) {
    if (!u.requests.delete(m.from)) return 'No such request';
    save(); sendFriends(u);
  },
  friend_remove(u, m) {
    if (!u.friends.delete(m.id)) return 'Not your friend';
    const o = users.get(m.id);
    o.friends.delete(u.id); save(); sendFriends(u); sendFriends(o);
  },
  create(u, m) { create(u, m.max, false, m.mode); },
  join(u, m) {
    const r = rooms.get(String(m.code || '').toUpperCase());
    if (r && r.banned.has(u.id)) return 'You were removed from this room';
    return join(u, r);
  },
  quick(u, m) {
    const max = SIZES.includes(m.max) ? m.max : 4;
    const r = [...rooms.values()].find(x => x.public && !x.started && x.mode === (m.mode === 'ffa' ? 'ffa' : 'bedwars') && x.max === max && x.players.size < max && !x.banned.has(u.id));
    if (r) return join(u, r);
    create(u, max, true, m.mode);
  },
  invite(u, m) {
    if (!u.room) return 'Create a room first';
    if (!u.friends.has(m.to)) return 'You can only invite friends';
    send(users.get(m.to), { t: 'invite', from: brief(u.id), code: u.room });
  },
  team(u, m) {
    const r = rooms.get(u.room);
    if (!r || r.started || !TEAMS.includes(m.team)) return 'Cannot change team';
    const limit = Math.ceil(r.max / 2);
    if ([...r.players].filter(([id, p]) => id !== u.id && p.team === m.team).length >= limit) return 'Team is full';
    Object.assign(r.players.get(u.id), { team: m.team, ready: false }); sendRoom(r);
  },
  ready(u, m) {
    const r = rooms.get(u.room);
    if (!r || r.started) return 'Not in a lobby';
    r.players.get(u.id).ready = !!m.ready; sendRoom(r);
  },
  kick(u, m) {
    const r = rooms.get(u.room);
    if (!r || r.host !== u.id || m.id === u.id || !r.players.has(m.id)) return 'Not allowed';
    const o = users.get(m.id);
    r.banned.add(o.id); leave(o); send(o, { t: 'kicked' });
  },
  start(u) {
    const r = rooms.get(u.room);
    if (!r || r.host !== u.id || r.started) return 'Only the host can start';
    const list = [...r.players];
    if (list.length < 2 || (r.mode !== 'ffa' && new Set(list.map(([, p]) => p.team)).size < 2)) return 'Need at least 2 players (2 teams in BedWars)';
    if (list.some(([id]) => !users.get(id).ws)) return 'A player is offline';
    if (list.some(([id, p]) => id !== r.host && !p.ready)) return 'Not everyone is ready';
    r.started = true; sendRoom(r);
    if (r.mode === 'ffa') startFFA(r);
  },
  leave(u) { leave(u); },
  mv(u, m) {
    const s = player(u), now = Date.now();
    if (!s || s.dead || ![m.x, m.y, m.z, m.yaw].every(Number.isFinite)) return;
    const dt = Math.min(1, (now - s.moved) / 1000);
    if (Math.hypot(m.x - s.x, m.z - s.z) > 9 * dt + 1.5 || m.y - s.y > 12 * dt + 1.5 || Math.abs(m.x) > 120 || Math.abs(m.z) > 120 || m.y > 30)
      return send(u, { t: 'ffa_pos', x: s.x, y: s.y, z: s.z });
    Object.assign(s, { x: m.x, y: m.y, z: m.z, yaw: m.yaw, moved: now });
    if (s.y < -10) kill(rooms.get(u.room), u.id, now - s.hitAt < 8000 ? s.by : null);
  },
  atk(u, m) {
    const s = player(u), o = s && rooms.get(u.room).match.p.get(m.id), now = Date.now();
    if (!o || o === s || s.dead || o.dead || now - s.attacked < 450 || now < o.safe) return;
    s.attacked = now;
    const dx = o.x - s.x, dz = o.z - s.z, d = Math.hypot(dx, dz);
    if (d > 4.2 || Math.abs(o.y - s.y) > 3 || (d > 0.8 && (-Math.sin(s.yaw) * dx - Math.cos(s.yaw) * dz) / d < 0.4)) return;
    Object.assign(o, { hp: o.hp - 4, by: u.id, hitAt: now });
    tell(rooms.get(u.room), { t: 'ffa_hit', id: m.id, by: u.id, kx: dx / (d || 1), kz: dz / (d || 1) });
    if (o.hp <= 0) kill(rooms.get(u.room), m.id, u.id);
  }
};

function hello(ws, m) {
  let u = m.token && [...users.values()].find(x => x.token === m.token);
  if (!u) {
    const name = String(m.name || '').trim();
    if (!/^[A-Za-z0-9_]{3,16}$/.test(name)) return ws.send(JSON.stringify({ t: 'error', error: 'Name: 3-16 letters, numbers or _' }));
    if ([...users.values()].some(x => x.name.toLowerCase() === name.toLowerCase())) return ws.send(JSON.stringify({ t: 'error', error: 'Name is taken' }));
    u = { id: crypto.randomBytes(4).toString('hex'), name, token: crypto.randomBytes(24).toString('hex'), friends: new Set(), requests: new Set() };
    users.set(u.id, u); save();
  }
  clearTimeout(u.timer);
  if (u.ws) u.ws.close();
  u.ws = ws; ws.user = u;
  send(u, { t: 'welcome', id: u.id, name: u.name, token: u.token });
  sendFriends(u); notifyFriends(u);
  if (rooms.has(u.room)) sendRoom(rooms.get(u.room));
  if (player(u)) send(u, startMsg(rooms.get(u.room), u.id));
}

const wss = new WebSocketServer({ port: PORT, maxPayload: 2048 });
wss.on('connection', ws => {
  let count = 0;
  const reset = setInterval(() => (count = 0), 1000);
  ws.on('error', () => {});
  ws.on('message', raw => {
    if (++count > 40) return ws.close(1008, 'Too many messages');
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'hello') return ws.user ? undefined : hello(ws, m);
    if (!ws.user || !Object.hasOwn(actions, m.t)) return;
    const error = actions[m.t](ws.user, m);
    if (typeof error === 'string') send(ws.user, { t: 'error', error });
  });
  ws.on('close', () => {
    clearInterval(reset);
    const u = ws.user;
    if (!u || u.ws !== ws) return;
    u.ws = null;
    notifyFriends(u);
    if (rooms.has(u.room)) sendRoom(rooms.get(u.room));
    u.timer = setTimeout(() => leave(u), GRACE);
  });
});
console.log('Lobby server on port ' + PORT);
